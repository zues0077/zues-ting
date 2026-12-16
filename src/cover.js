// 封面代理：把插件给出的第三方封面图（含 Chrome 不能解码的 HEIC）转成浏览器可显示的 JPEG。
// 免登录（<img> 标签带不了鉴权头），但只允许白名单域名、只允许 GET，缓存 key 用 URL 的 host+path（签名 query 会变）。
// 磁盘缓存落在 DATA_DIR/.cover-cache（容器挂载内），内存 LRU 加速；并发小队列防上游 CDN 限流。
import fs from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import crypto from 'node:crypto'
import path from 'node:path'
import { createRequire } from 'node:module'
import { paths } from './store.js'

const require = createRequire(import.meta.url)
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const MAX_BYTES = 12 * 1024 * 1024
const MAX_INPUT_EDGE = 1600 // 解码后最长边上限（防超大图吃内存）
const JPEG_QUALITY = 82
const MEM_MAX_ITEMS = 300
const MEM_MAX_BYTES = 48 * 1024 * 1024
const CONCURRENCY = 3
const FETCH_TIMEOUT_MS = 15000

// 仅允许插件声明过的图片域名（子域通配）；COVER_EXTRA_HOSTS 仅供测试注入本地上游
const ALLOWED = [
  '*.fqnovelpic.com',
  '*.qtfm.cn',
  '*.lrts.me',
  '*.gzlzfm.com',
  '*.bookan.com.cn',
  ...(process.env.COVER_EXTRA_HOSTS ? process.env.COVER_EXTRA_HOSTS.split(',').map(s => s.trim()).filter(Boolean) : []),
]

function hostAllowed(hostname) {
  const h = String(hostname || '').toLowerCase()
  return ALLOWED.some(rule => {
    const r = rule.replace(/^\*\./, '')
    return rule.startsWith('*.') ? (h !== r && h.endsWith('.' + r)) : h === r
  })
}

function cacheKeyOf(u) {
  return crypto.createHash('sha1').update(`${u.hostname}|${u.pathname}`).digest('hex').slice(0, 32)
}

function cacheDir() {
  return path.join(paths.DATA_DIR, '.cover-cache')
}

// ---- 内存 LRU ----
const mem = new Map() // key -> {buf, ct}
let memBytes = 0
function memGet(k) {
  const e = mem.get(k)
  if (!e) return null
  mem.delete(k); mem.set(k, e) // 刷新
  return e
}
function memSet(k, e) {
  if (mem.has(k)) memBytes -= mem.get(k).buf.length
  mem.set(k, e); memBytes += e.buf.length
  while (mem.size > MEM_MAX_ITEMS || memBytes > MEM_MAX_BYTES) {
    const [oldK, oldV] = mem.entries().next().value
    mem.delete(oldK); memBytes -= oldV.buf.length
  }
}

// ---- 并发闸门：同一时刻最多 CONCURRENCY 个上游拉取 ----
let running = 0
const waiters = []
async function withGate(fn) {
  if (running >= CONCURRENCY) await new Promise(r => waiters.push(r))
  running++
  try { return await fn() }
  finally { running--; const next = waiters.shift(); if (next) next() }
}

// 同 key 并发去重
const inflight = new Map()

function fetchUpstream(u) {
  return new Promise((resolve, reject) => {
    const mod = u.protocol === 'https:' ? https : http
    const req = mod.request(u, {
      method: 'GET',
      headers: { 'User-Agent': UA, Accept: 'image/*,*/*;q=0.8', Referer: u.origin + '/' },
      timeout: FETCH_TIMEOUT_MS,
      rejectUnauthorized: false,
    }, res => {
      if (res.statusCode !== 200 && res.statusCode !== 206) {
        res.resume()
        return reject(Object.assign(new Error('upstream HTTP ' + res.statusCode), { status: 502 }))
      }
      const chunks = []
      let size = 0
      res.on('data', c => {
        size += c.length
        if (size > MAX_BYTES) { req.destroy(new Error('upstream too large')); return }
        chunks.push(Buffer.from(c))
      })
      res.on('end', () => resolve({
        buffer: Buffer.concat(chunks),
        contentType: String(res.headers['content-type'] || ''),
      }))
      res.on('error', reject)
    })
    req.on('timeout', () => req.destroy(new Error('upstream timeout')))
    req.on('error', reject)
    req.end()
  })
}

function isHeic(buf, ct) {
  if (/heic|heif/i.test(ct)) return true
  if (buf.length < 12) return false
  if (buf.slice(4, 8).toString('ascii') !== 'ftyp') return false
  const brand = buf.slice(8, 12).toString('ascii').replace('\0', ' ').trim()
  return ['mif1', 'msf1', 'heic', 'heix', 'hevc', 'hevx'].includes(brand)
}

function sniffImage(buf) {
  if (buf.length < 4) return ''
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg'
  if (buf.slice(0, 4).toString('ascii') === '\x89PNG') return 'image/png'
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  if (buf.slice(0, 4).toString('ascii') === 'GIF8') return 'image/gif'
  if (buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp'
  return ''
}

let heicLibs = null
function loadHeicLibs() {
  if (heicLibs) return heicLibs
  // 纯 JS：libheif-wasm bundle（导出工厂函数，调用后拿 HeifDecoder）+ heic-decode + jpeg-js encoder（无原生依赖）
  const mod = require('./vendor/heic/libheif-bundle.cjs')
  const libheif = typeof mod === 'function' ? mod() : mod
  const decode = require('./vendor/heic/heic-decode.cjs')(libheif)
  const jpegEncode = require('./vendor/heic/jpeg-encoder.cjs')
  heicLibs = { decode, jpegEncode }
  return heicLibs
}

function encodeJpeg(img, quality = JPEG_QUALITY) {
  const { jpegEncode } = loadHeicLibs()
  const out = jpegEncode({ data: Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength), width: img.width, height: img.height }, quality)
  return Buffer.isBuffer(out.data) ? out.data : Buffer.from(out.data)
}

// 超大图缩边：最近邻缩放（封面展示尺寸小，够用且省内存）
function shrinkRgba(img, maxEdge) {
  const { width, height, data } = img
  const edge = Math.max(width, height)
  if (edge <= maxEdge) return img
  const scale = maxEdge / edge
  const w = Math.max(1, Math.round(width * scale))
  const h = Math.max(1, Math.round(height * scale))
  const out = new Uint8ClampedArray(w * h * 4)
  for (let y = 0; y < h; y++) {
    const sy = Math.min(height - 1, Math.floor(y / scale))
    for (let x = 0; x < w; x++) {
      const sx = Math.min(width - 1, Math.floor(x / scale))
      const si = (sy * width + sx) * 4
      const di = (y * w + x) * 4
      out[di] = data[si]; out[di + 1] = data[si + 1]; out[di + 2] = data[si + 2]; out[di + 3] = data[si + 3]
    }
  }
  return { width: w, height: h, data: out }
}

async function decodeHeicToJpeg(buf) {
  const { decode } = loadHeicLibs()
  const img = await decode.one({ buffer: buf })
  return encodeJpeg(shrinkRgba(img, MAX_INPUT_EDGE))
}

async function toDisplayable(buf, ct) {
  if (isHeic(buf, ct)) {
    return { buf: await decodeHeicToJpeg(buf), ct: 'image/jpeg', converted: true }
  }
  const sniffed = sniffImage(buf)
  if (sniffed) return { buf, ct: sniffed, converted: false }
  // 未知/文本响应：视为失败不缓存
  throw Object.assign(new Error('upstream not an image'), { status: 502 })
}

async function produce(key, u) {
  const dir = cacheDir()
  const file = path.join(dir, key + '.bin')
  const meta = path.join(dir, key + '.json')
  try {
    const buf = await fs.readFile(file)
    const m = JSON.parse(await fs.readFile(meta, 'utf8'))
    if (buf.length && m && m.ct) {
      const e = { buf, ct: m.ct }
      memSet(key, e)
      return e
    }
  } catch { /* miss */ }

  const result = await withGate(async () => {
    const up = await fetchUpstream(u)
    // 上游 content-type 不总是可信（有的 CDN 返回 application/octet-stream），能嗅出魔数就按魔数
    if (/^image\/(png|jpeg|webp|gif|bmp)$/i.test(up.contentType)) {
      return { buf: up.buffer, ct: up.contentType.toLowerCase(), converted: false }
    }
    return toDisplayable(up.buffer, up.contentType)
  })
  const e = { buf: result.buf, ct: result.ct }
  memSet(key, e)
  try {
    await fs.mkdir(dir, { recursive: true })
    const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp'
    await fs.writeFile(tmp, e.buf)
    await fs.rename(tmp, file)
    await fs.writeFile(meta, JSON.stringify({ ct: e.ct, at: Date.now(), src: u.hostname + u.pathname }), 'utf8')
  } catch { /* 缓存写失败不影响返回 */ }
  return e
}

/** 取封面（供 server.js 路由调用）：u 参数是完整第三方 URL */
export async function handleCover(req, res, rawUrl) {
  const send = (status, body, extra = {}) => {
    if (res.headersSent) return
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...extra })
    res.end(JSON.stringify(body))
  }
  let u
  try {
    u = new URL(String(rawUrl || ''))
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad protocol')
  } catch { return send(400, { error: '缺或非法 u 参数' }) }
  if (!hostAllowed(u.hostname)) return send(403, { error: '域名不在封面白名单: ' + u.hostname })

  const key = cacheKeyOf(u)
  let hit = memGet(key)
  if (!hit) {
    let p = inflight.get(key)
    if (!p) {
      p = produce(key, u).finally(() => inflight.delete(key))
      inflight.set(key, p)
    }
    try { hit = await p }
    catch (e) {
      return send(e?.status || 502, { error: '封面拉取失败: ' + (e?.message || e) }, { 'Cache-Control': 'no-store' })
    }
  }
  res.writeHead(200, {
    'Content-Type': hit.ct,
    'Content-Length': hit.buf.length,
    'Cache-Control': 'public, max-age=86400',
  })
  res.end(req.method === 'HEAD' ? undefined : hit.buf)
}
