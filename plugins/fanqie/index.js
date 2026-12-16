// 番茄听书插件（fanqie，番茄小说/番茄畅听）
// 链路：openfanqie(MIT) 匿名设备签名 → playinfo 拿 video_list（main_url base64 + spade_a）
//       → decodeSpade 推导 AES-128 key（spade_a）→ 下载 CENC 加密 MP4 → CENC AES-CTR 解密 → 本地缓存
// 2026-12-15 实测：番茄音频为 HE-AAC v2（aac_he_v2）mp4a，纯 JS 解密后 ffmpeg 完整解码零错误，无需转码。
// 注意：插件返回 { localFile }（缓存文件路径），由宿主 /audio 直出文件（见 server.js 的 localFile 分支）。
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { FanqieClient } from './vendor/openfanqie/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const CACHE_DIR = process.env.FQ_AUDIO_CACHE_DIR || path.join(__dirname, '.cache')
const CACHE_MAX_BYTES = 600 * 1024 * 1024 // 600MB 上限，LRU 淘汰
const UA_CDN = 'Mozilla/5.0 (Linux; Android 13; 23127PN0CC) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36'
const PLAYINFO = '/reading/reader/audio/playinfo/'

let client = null
function getClient(host) {
  if (client) return client
  const profilePath = path.join(CACHE_DIR, 'device.json')
  client = new FanqieClient({ profilePath, timeoutMs: Number(host.config?.timeoutMs) || 20000 })
  return client
}

// 番茄风控识别：同一瞬间并发 ≥2 个上游请求会被限流（HTTP 200 + 空响应体/非 JSON）。
// 实测（2026-12-16，17960 出口）：2 并发立即全部失败，但同一设备仅等 1~2 秒就恢复，
// 串行 300ms 间隔连发 8 次全成功 → 这是瞬时限流，不是设备被封。这里只做识别，处置见 withClient。
function isDeviceBlockedError(e) {
  const msg = String(e?.message || '')
  if (/响应不是 JSON|返回非 JSON/.test(msg)) return true
  if (Number(e?.status) === 200 && !String(e?.body || '').trim()) return true
  return false
}
let rotateChain = null
function rotateDevice(host) {
  if (!rotateChain) {
    rotateChain = (async () => {
      const profilePath = path.join(CACHE_DIR, 'device.json')
      try { if (fs.existsSync(profilePath)) fs.renameSync(profilePath, profilePath + '.blocked-' + Date.now()) } catch {}
      client = null
      return getClient(host)
    })().finally(() => { rotateChain = null })
  }
  return rotateChain
}

// 上游节流：番茄对并发敏感 → 所有上游请求串行排队 + 最小间隔。
// 换设备后 60s 内不再连环换（防不停造新设备）；只有同设备退避重试仍失败才换。
const MIN_GAP_MS = Number(process.env.FQ_MIN_GAP_MS ?? 350)
const ROTATE_COOLDOWN_MS = 60000
// 命中限流后同设备退避重试：实测 1~2 秒即恢复（不丢设备、不重新注册）
const RATE_LIMIT_RETRY_DELAYS = [1200, 2500]
let lastRotateAt = 0
let queueTail = Promise.resolve()
let lastUpstreamAt = 0
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function enqueue(fn) {
  const run = queueTail.then(async () => {
    const wait = lastUpstreamAt + MIN_GAP_MS - Date.now()
    if (wait > 0) await sleep(wait)
    try { return await fn() } finally { lastUpstreamAt = Date.now() }
  })
  queueTail = run.catch(() => {})
  return run
}
async function withClient(host, fn) {
  // 整个重试过程占着队列：退避期间不让其它请求插进来并发打上游（并发就是触发条件）
  return enqueue(async () => {
    // 阶段一：同设备退避重试（瞬时限流，不换设备）
    for (let i = 0; i <= RATE_LIMIT_RETRY_DELAYS.length; i++) {
      try {
        return await fn(getClient(host))
      } catch (e) {
        if (!isDeviceBlockedError(e)) throw e
        const delay = RATE_LIMIT_RETRY_DELAYS[i]
        if (delay == null) {
          // 阶段二：退避都失败才认为设备本身被限 → 换新设备重试一次（60s 冷却防连环造设备）
          if (Date.now() - lastRotateAt < ROTATE_COOLDOWN_MS) throw e
          console.warn('[fanqie] 退避重试仍失败，换新设备身份重试:', String(e?.message || '').slice(0, 120))
          await rotateDevice(host)
          lastRotateAt = Date.now()
          return await fn(getClient(host))
        }
        console.warn(`[fanqie] 上游瞬时限流（空响应/非JSON），${delay}ms 后同设备重试 #${i + 1}:`, String(e?.message || '').slice(0, 120))
        await sleep(delay)
      }
    }
  })
}

function ensureCacheDir() {
  try { fs.mkdirSync(CACHE_DIR, { recursive: true }) } catch {}
}

// ---- 文本工具 ----
function str(v) { return v == null ? '' : String(v) }

// 长整数 id 保真：ID 是 19 位字符串，不能用 Number（有的 SDK 已给字符串，这里再防一层）
function safeId(v) {
  const s = str(v).trim()
  return /^\d+$/.test(s) ? s : s
}

// ---- spade_a → keyHex（移植自 soda-decrypt/lib/decode-spade.js，MIT；与 fqapi Rust 测试向量一致）----
const SPADE_PREFIX = [0xfa, 0x55]
function bitCount(v) {
  let x = v >>> 0
  x -= (x >>> 1) & 0x55555555
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333)
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24
}
function decodeBase36(v) {
  if (v >= 48 && v <= 57) return v - 48
  if (v >= 97 && v <= 122) return v - 97 + 10
  return 0xff
}
function decryptSpadeInner(bytes) {
  const result = new Uint8Array(bytes.length)
  const buff = Uint8Array.from([...SPADE_PREFIX, ...bytes])
  for (let i = 0; i < bytes.length; i++) {
    const raw = (bytes[i] ^ buff[i]) - bitCount(i) - 21
    result[i] = raw >= 0 ? raw : ((raw % 255) + 255) % 255
  }
  return result
}
export function decodeSpade(playAuth) {
  const bytes = Buffer.from(playAuth, 'base64')
  if (bytes.length < 3) throw new Error('spade_a too short')
  const paddingLength = (bytes[0] ^ bytes[1] ^ bytes[2]) - 48
  if (paddingLength < 0 || bytes.length < paddingLength + 2) throw new Error('invalid spade_a padding')
  const tmp = decryptSpadeInner(bytes.subarray(1, bytes.length - paddingLength))
  if (!tmp.length) throw new Error('spade inner decrypt failed')
  const endIndex = 1 + (bytes.length - paddingLength - 2) - decodeBase36(tmp[0])
  const keyStr = Buffer.from(tmp.subarray(1, endIndex)).toString('utf8')
  if (!/^[0-9a-fA-F]{32}$/.test(keyStr)) throw new Error('spade key extraction failed')
  return keyStr.toLowerCase()
}

// ---- CENC AES-CTR 解密（移植自 soda-decrypt/lib/cenc.js，MIT）----
function readBoxes(buf, start, end) {
  const boxes = []
  let p = start
  while (p + 8 <= end) {
    let size = buf.readUInt32BE(p)
    const type = buf.toString('latin1', p + 4, p + 8)
    let header = 8
    if (size === 1) { size = Number(buf.readBigUInt64BE(p + 8)); header = 16 }
    else if (size === 0) size = end - p
    if (size < 8 || p + size > end) break
    boxes.push({ type, start: p, size, header, dataStart: p + header, dataEnd: p + size })
    p += size
  }
  return boxes
}
const find = (boxes, type) => boxes.find(b => b.type === type)

function decryptSample(out, sample, key) {
  const counter = Buffer.alloc(16)
  sample.iv.copy(counter, 0)
  const cip = crypto.createCipheriv('aes-128-ctr', key, counter)
  const dec = Buffer.concat([cip.update(out.subarray(sample.off, sample.off + sample.size)), cip.final()])
  dec.copy(out, sample.off)
}

function patchSampleEntry(out, stsd, data) {
  const encaIdx = out.indexOf('enca', stsd.start)
  if (encaIdx < 0 || encaIdx >= stsd.dataEnd) return 'mp4a'
  // 依据 sinf/frma 判断真实 codec（番茄音频实测为 mp4a；fanqie-lite-api issue #1 提到过 Opus 情形）
  const sinfIdx = out.indexOf('sinf', encaIdx)
  let codec = 'mp4a'
  if (sinfIdx >= 0) {
    const frmaIdx = out.indexOf('frma', sinfIdx)
    if (frmaIdx >= 0) {
      const fourcc = out.toString('latin1', frmaIdx + 4, frmaIdx + 8)
      if (fourcc === 'mp4a' || fourcc === 'Opus' || fourcc === 'fLaC') { codec = fourcc }
    }
  }
  if (codec === 'Opus') {
    // 若内层是 Opus（dOps 存在）→ 改回 Opus；否则按容器内 esds 判断
    const hasDOps = out.indexOf('dOps', encaIdx) >= 0 && out.indexOf('dOps', encaIdx) < stsd.dataEnd
    const hasEsds = out.indexOf('esds', encaIdx) >= 0 && out.indexOf('esds', encaIdx) < stsd.dataEnd
    if (!hasDOps && hasEsds) codec = 'mp4a'
  }
  out.write(codec, encaIdx, 4, 'latin1')
  // senc/saiz/saio 清零：同尺寸改 free（避免宽松解析器误判仍加密）
  for (const t of ['senc', 'saiz', 'saio']) {
    let i = out.indexOf(t, 0)
    while (i >= 0) {
      out.write('free', i, 4, 'latin1')
      i = out.indexOf(t, i + 4)
    }
  }
  return codec
}

export function decryptM4A(data, key) {
  const top = readBoxes(data, 0, data.length)
  const moov = find(top, 'moov')
  if (!moov) throw new Error('no moov box')
  if (top.some(b => b.type === 'moof')) throw new Error('fragmented MP4 暂不支持')
  const out = Buffer.from(data)
  const trak = find(readBoxes(data, moov.dataStart, moov.dataEnd), 'trak')
  const mdia = find(readBoxes(data, trak.dataStart, trak.dataEnd), 'mdia')
  const minf = find(readBoxes(data, mdia.dataStart, mdia.dataEnd), 'minf')
  const stbl = find(readBoxes(data, minf.dataStart, minf.dataEnd), 'stbl')
  const stblBoxes = readBoxes(data, stbl.dataStart, stbl.dataEnd)
  const stsz = find(stblBoxes, 'stsz')
  const stco = find(stblBoxes, 'stco')
  const stsc = find(stblBoxes, 'stsc')
  const stsd = find(stblBoxes, 'stsd')
  const senc = find(stblBoxes, 'senc')
  if (!stsz || !stco || !stsc) throw new Error('missing sample tables')

  const sampleCount = data.readUInt32BE(stsz.dataStart + 8)
  const sizes = []
  { let p = stsz.dataStart + 12; for (let i = 0; i < sampleCount; i++) { sizes.push(data.readUInt32BE(p)); p += 4 } }
  const chunkCount = data.readUInt32BE(stco.dataStart + 4)
  const chunkOffsets = []
  { let p = stco.dataStart + 8; for (let i = 0; i < chunkCount; i++) { chunkOffsets.push(data.readUInt32BE(p)); p += 4 } }
  const stscCount = data.readUInt32BE(stsc.dataStart + 4)
  const stscEntries = []
  { let p = stsc.dataStart + 8; for (let i = 0; i < stscCount; i++) { stscEntries.push({ first_chunk: data.readUInt32BE(p), spc: data.readUInt32BE(p + 4) }); p += 12 } }
  const spcFor = c => { let spc = stscEntries[0].spc; for (const e of stscEntries) if (c >= e.first_chunk) spc = e.spc; return spc }
  const samples = []
  let si = 0
  for (let c = 0; c < chunkOffsets.length; c++) {
    const spc = spcFor(c + 1)
    let off = chunkOffsets[c]
    for (let s = 0; s < spc && si < sizes.length; s++) { samples.push({ off, size: sizes[si] }); off += sizes[si]; si++ }
  }
  if (si !== sizes.length) throw new Error('sample count mismatch')
  if (!senc) throw new Error('no senc box (not encrypted?)')
  let p = senc.dataStart
  const vf = data.readUInt32BE(p); const flags = vf & 0xffffff; const scount = data.readUInt32BE(p + 4); p += 8
  const ivSize = (vf >>> 24) === 1 ? 16 : 8
  const ivs = []
  for (let i = 0; i < scount; i++) {
    ivs.push(Buffer.from(data.subarray(p, p + ivSize))); p += ivSize
    if (flags & 0x02) { const sub = data.readUInt16BE(p); p += 2 + sub * 6 }
  }
  if (ivs.length !== samples.length) throw new Error('senc iv count mismatch')
  for (let i = 0; i < samples.length; i++) { samples[i].iv = ivs[i]; decryptSample(out, samples[i], key) }
  const codec = patchSampleEntry(out, stsd, data)
  return { buffer: out, codec, decryptedBytes: samples.reduce((a, s) => a + s.size, 0) }
}

// ---- 缓存 LRU 管理 ----
function cachePath(chapterId) {
  const h = crypto.createHash('sha256').update(chapterId).digest('hex').slice(0, 24)
  return path.join(CACHE_DIR, h + '.m4a')
}
function cacheList() {
  ensureCacheDir()
  try {
    return fs.readdirSync(CACHE_DIR).filter(f => f.endsWith('.m4a')).map(f => {
      const st = fs.statSync(path.join(CACHE_DIR, f))
      return { f, size: st.size, mtime: st.mtimeMs }
    })
  } catch { return [] }
}
function evictIfNeeded(need) {
  const list = cacheList().sort((a, b) => a.mtime - b.mtime)
  let total = list.reduce((a, x) => a + x.size, 0)
  for (const x of list) {
    if (total + need <= CACHE_MAX_BYTES) break
    try { fs.unlinkSync(path.join(CACHE_DIR, x.f)) } catch {}
    total -= x.size
  }
}

// ---- 取流 ----
function pickUrl(v) {
  let u = str(v.main_url)
  if (u && !/^https?:\/\//.test(u)) {
    try { const dec = Buffer.from(u, 'base64').toString('utf8'); if (/^https?:\/\//.test(dec)) u = dec } catch {}
  }
  if (u && !/^https?:\/\//.test(u)) u = ''
  if (!u) {
    let b = str(v.backup_url_1)
    if (b && !/^https?:\/\//.test(b)) { try { const d = Buffer.from(b, 'base64').toString('utf8'); if (/^https?:\/\//.test(d)) b = d } catch {} }
    if (/^https?:\/\//.test(b)) u = b
  }
  return u
}

async function fetchPlayinfo(bookId, itemId, host, tone = '0') {
  const data = await withClient(host, (c) => c.get(PLAYINFO, [
    ['book_id', String(bookId)], ['item_ids', String(itemId)], ['tone_id', String(tone)],
    ['req_type', '0'], ['is_local_book', 'false'],
  ]))
  const rows = Array.isArray(data) ? data : data?.video_model_datas
  if (!Array.isArray(rows) || !rows.length) throw new Error('番茄未返回音频信息（可能无官方朗读）')
  const model = typeof rows[0].video_model === 'string' ? JSON.parse(rows[0].video_model) : rows[0].video_model
  const listRaw = model?.video_list
  const list = Array.isArray(listRaw) ? listRaw : listRaw ? Object.values(listRaw) : []
  if (!list.length) throw new Error('番茄未返回可播放的音频档位')
  const v = list.slice().sort((a, b) => (Number(b.real_bitrate || b.bitrate) || 0) - (Number(a.real_bitrate || a.bitrate) || 0))[0]
  return { v, model }
}

async function downloadCdn(url, host) {
  // 走 host.request 以复用白名单/大小限制；但音频最大可到 30MB+，host 单一 MAX_BYTES=8MB 不够
  // → 直接用 node fetch（该 URL 来自番茄 playinfo，非用户传入；长度由 size 限制）
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 60000)
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA_CDN }, signal: controller.signal, redirect: 'follow' })
    if (!res.ok) throw new Error('音频下载失败 HTTP ' + res.status)
    const len = Number(res.headers.get('content-length') || 0)
    if (len > 80 * 1024 * 1024) throw new Error('音频过大 ' + len)
    return Buffer.from(await res.arrayBuffer())
  } finally { clearTimeout(timer) }
}

// ---- 插件三接口 ----
export async function search(keyword, page, host) {
  const r = await withClient(host, (c) => c.search(keyword, { tab: 2 /* 听书 */, offset: (Math.max(1, Number(page) || 1) - 1) * 10, count: 10 }))
  const books = (r.books || []).map(b => ({
    id: safeId(b.bookId),
    title: b.title || b.bookName || '',
    author: b.author || '',
    cover: b.coverUrl || b.coverUrlHd || '',
    narrator: b.author || '',
    chaptersCount: Number(b.serialCount || b.contentChapterNumber || 0) || 0,
    description: b.abstract || '',
  })).filter(b => b.id && b.title)
  return { books, total: books.length }
}

export async function chapters(bookId, host) {
  const id = String(bookId)
  const cat = await withClient(host, (c) => c.catalog(id))
  const list = (cat.chapters || []).map((ch, i) => ({
    // 复合章节 id：itemId|bookId|index —— audio() 无状态解析
    id: `${ch.itemId}|${id}|${ch.index ?? i}`,
    title: ch.title || `第${(ch.index ?? i) + 1}集`,
    section: (ch.index ?? i) + 1,
    duration: 0, // playinfo 才给时长，目录里没有
  }))
  return { chapters: list, total: list.length }
}

export async function audio(chapterId, host) {
  const parts = String(chapterId).split('|')
  if (parts.length < 2) throw new Error('番茄章节 id 格式错误: ' + chapterId)
  const [itemId, bookId] = parts
  if (!itemId || !bookId) throw new Error('番茄章节 id 缺 itemId/bookId')

  ensureCacheDir()
  const out = cachePath(String(chapterId))
  if (fs.existsSync(out) && fs.statSync(out).size > 0) {
    try { fs.utimesSync(out, new Date(), new Date()) } catch {}
    return { localFile: out, contentType: 'audio/mp4', codec: 'mp4a' }
  }

  const { v } = await fetchPlayinfo(bookId, itemId, host)
  if (!v.encrypt || !v.spade_a) throw new Error('番茄返回了未加密或缺少 spade_a 的流')
  const keyHex = decodeSpade(v.spade_a)
  const url = pickUrl(v)
  if (!url) throw new Error('番茄未返回 main_url')
  const encBuf = await downloadCdn(url, host)
  const { buffer, codec } = decryptM4A(encBuf, Buffer.from(keyHex, 'hex'))

  evictIfNeeded(buffer.length)
  const tmp = out + '.tmp-' + process.pid
  fs.writeFileSync(tmp, buffer)
  fs.renameSync(tmp, out)
  return { localFile: out, contentType: 'audio/mp4', codec, duration: Number((await Promise.resolve(0)) || 0) }
}
