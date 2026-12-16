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

// ---- 运行时单例（挂 globalThis）----
// 网关 reload 会用 `index.js?v=时间戳` 重新 import 插件（src/registry.js:65-89），却不清 ESM 缓存、
// 也不等旧实例结束 → 模块级变量会变成第二份：两条互不可见的串行队列 + 两个 client 同写 device.json，
// 冷却时间戳也归零。实测（2026-12-16）这是唯一能真正造出「同刻 ≥2 并发打上游」的路径。
// 因此队列、间隔、冷却、设备状态一律放进程级单例，reload 多少次都共用同一份。
const RUNTIME_KEY = '__fanqieRuntime_v1'
function runtime() {
  if (!globalThis[RUNTIME_KEY]) {
    globalThis[RUNTIME_KEY] = {
      client: null,
      rotateChain: null,
      queueTail: Promise.resolve(),
      lastUpstreamAt: 0,
      lastRotateAt: 0,      // 任意换设备（含到期换新）
      lastFailRotateAt: 0,  // 失败触发的换设备（受冷却约束）
      circuitUntil: 0,
      rotateFailStreak: 0,
      needsWarm: false,
      lastOkAt: 0,
      metaFlushedAt: 0,
    }
  }
  return globalThis[RUNTIME_KEY]
}

function getClient(host) {
  const rt = runtime()
  if (rt.client) return rt.client
  const profilePath = path.join(CACHE_DIR, 'device.json')
  rt.client = new FanqieClient({ profilePath, timeoutMs: Number(host?.config?.timeoutMs) || 20000 })
  return rt.client
}

// 番茄风控识别（2026-12-16 实测）：被拒的形态是 HTTP 200 + 空响应体（非 JSON）。
// 更重要的是「设备寿命」：全新设备每分钟单发一次，连续成功 8 分钟、第 9 分钟起持续空响应且不再恢复；
// 串行 350ms 连发 42 次全成功；全新设备直接 2 并发立刻全空，但先串行预热 1 次后 2 并发正常。
// → 空响应 ① 新设备还没预热 ② 设备已过期。两者处置不同：预热是等，过期是换。见 withClient。
function isDeviceBlockedError(e) {
  const msg = String(e?.message || '')
  if (/响应不是 JSON|返回非 JSON/.test(msg)) return true
  if (Number(e?.status) === 200 && !String(e?.body || '').trim()) return true
  return false
}
// 401/403 与业务码 110(ILLEGAL_ACCESS)/100(FAST_REJECT) 才是「这台设备被上游判死」
function isAuthFailError(e) {
  const st = Number(e?.status)
  if (st === 401 || st === 403) return true
  const code = Number(e?.code)
  return code === 110 || code === 100
}
// 429/5xx/传输错误：同设备短退避即可，不该退役设备
function isTransientError(e) {
  const st = Number(e?.status)
  if (st === 429 || (st >= 500 && st < 600)) return true
  if (st === 401 || st === 403) return false
  const msg = String(e?.message || '')
  return /aborted|abort|timeout|timed out|ECONN|socket|network|fetch failed/i.test(msg)
}

function hostLog(host, level, ...args) {
  // 走 host.log（registry.js:60 的 makePluginLog）→ 日志环里 source=fanqie；无 host.log 时退 console
  const sink = host?.log && typeof host.log[level] === 'function' ? host.log : console
  try { sink[level]('[fanqie]', ...args) } catch {}
}
function brief(e) { return String(e?.message || e).slice(0, 160) }

// 上游节流：所有上游请求串行排队 + 最小间隔带随机抖动（固定节奏本身就是风控特征）
const MIN_GAP_MS = Number(process.env.FQ_MIN_GAP_MS ?? 500)
const JITTER_MS = Number(process.env.FQ_JITTER_MS ?? 300)
// 空响应同设备只退避一次（设备过期时退避再久也没用，实测 9 分钟后 100% 空）
const EMPTY_RETRY_DELAY_MS = Number(process.env.FQ_EMPTY_RETRY_MS ?? 1200)
// 429/5xx/传输错误同设备短退避
const TRANSIENT_RETRY_DELAYS = [200, 400]
// 备用设备寿命参数（保留默认关闭）：实测设备寿命并不固定——同一台设备龄 29 分钟仍可用，
// 另一台每分钟保活却第 9 分钟失效 → 不按年龄主动换设备，只在真失败时换（见 withClient）。
// 需要时用 env 打开：FQ_DEVICE_TTL_MS / FQ_DEVICE_IDLE_MAX_MS
const DEVICE_TTL_MS = Number(process.env.FQ_DEVICE_TTL_MS ?? 0)
const DEVICE_IDLE_MAX_MS = Number(process.env.FQ_DEVICE_IDLE_MAX_MS ?? 0)
// 失败触发换设备的冷却（防不停造新设备触发更高层风控）；连续换设备仍失败 → 整机熔断
const ROTATE_COOLDOWN_MS = Number(process.env.FQ_ROTATE_COOLDOWN_MS ?? 10 * 60 * 1000)
const CIRCUIT_COOLDOWN_MS = Number(process.env.FQ_CIRCUIT_COOLDOWN_MS ?? 60 * 1000)
const CIRCUIT_MAX_ROTATE_FAILS = 2
// 新设备注册后先等 1.5s 再串行预热（跨集群同步窗口）
const WARMUP_DELAY_MS = 1500
const MAX_ROTATE_PER_CALL = 2
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// reload 后旧模块实例闭包仍在内存里（registry 会调本插件的 shutdown）→ 标记后旧实例不再发起上游请求
let moduleDisposed = false
let disposedReason = ''
export function shutdown(reason = 'reload') {
  if (moduleDisposed) return
  moduleDisposed = true
  disposedReason = String(reason)
}

function deviceFileInfo() {
  const f = path.join(CACHE_DIR, 'device.json')
  try {
    const st = fs.statSync(f)
    const p = JSON.parse(fs.readFileSync(f, 'utf8'))
    return { deviceId: String(p.deviceId || ''), createdAt: Date.parse(p.createdAt) || st.mtimeMs }
  } catch { return { deviceId: '', createdAt: 0 } }
}
function readMeta() {
  try { return JSON.parse(fs.readFileSync(path.join(CACHE_DIR, 'device-meta.json'), 'utf8')) } catch { return {} }
}
function writeMeta(rt) {
  const info = deviceFileInfo()
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true })
    fs.writeFileSync(path.join(CACHE_DIR, 'device-meta.json'), JSON.stringify({ deviceId: info.deviceId, createdAt: info.createdAt, lastOkAt: rt.lastOkAt }))
  } catch {}
  rt.metaFlushedAt = Date.now()
}
function markOk(rt) {
  rt.lastOkAt = Date.now()
  const info = deviceFileInfo()
  const meta = readMeta()
  // 换了设备就立刻落盘（不等到 30s 去抖），否则新设备的 lastOkAt 读不到
  if (Date.now() - rt.metaFlushedAt > 30000 || meta.deviceId !== info.deviceId) writeMeta(rt)
}
function deviceWarmed() {
  const info = deviceFileInfo()
  if (!info.deviceId) return false
  const meta = readMeta()
  return meta.deviceId === info.deviceId && Number(meta.lastOkAt) > 0
}
function deviceAgeText() {
  const info = deviceFileInfo()
  return info.createdAt ? `设备龄 ${Math.round((Date.now() - info.createdAt) / 60000)}min` : '设备龄未知'
}
function deviceStaleness() {
  const info = deviceFileInfo()
  if (!info.deviceId) return { expired: true, reason: '无设备档案' }
  const meta = readMeta()
  const lastOk = meta.deviceId === info.deviceId && meta.lastOkAt ? Number(meta.lastOkAt) : info.createdAt
  const now = Date.now()
  const age = now - info.createdAt
  const idle = now - lastOk
  const mins = (ms) => Math.round(ms / 60000)
  if (DEVICE_TTL_MS > 0 && age > DEVICE_TTL_MS) return { expired: true, reason: `设备龄 ${mins(age)}min 超过上限 ${mins(DEVICE_TTL_MS)}min` }
  if (DEVICE_IDLE_MAX_MS > 0 && idle > DEVICE_IDLE_MAX_MS) return { expired: true, reason: `已闲置 ${mins(idle)}min 超过上限 ${mins(DEVICE_IDLE_MAX_MS)}min` }
  return { expired: false }
}

function rotateDevice(rt, host, reason, { force = false } = {}) {
  if (rt.rotateChain) return rt.rotateChain
  rt.rotateChain = (async () => {
    const now = Date.now()
    const since = now - rt.lastFailRotateAt
    if (!force && rt.lastFailRotateAt && since < ROTATE_COOLDOWN_MS) {
      const e = new Error(`番茄设备失效（${reason}），但距上次换设备仅 ${Math.round(since / 1000)}s（冷却 ${Math.round(ROTATE_COOLDOWN_MS / 1000)}s），保留现设备`)
      e.status = 503
      throw e
    }
    const profilePath = path.join(CACHE_DIR, 'device.json')
    // 实测：每换一次设备 = 一次新的 device_register，旧设备被改名丢弃不再复用（.blocked-* 只增不删）
    try { if (fs.existsSync(profilePath)) fs.renameSync(profilePath, profilePath + '.blocked-' + Date.now()) } catch {}
    rt.client = null
    rt.lastRotateAt = now
    if (!force) rt.lastFailRotateAt = now
    rt.lastOkAt = 0
    rt.needsWarm = true
    writeMeta(rt)
    hostLog(host, 'warn', `换新设备身份（原因：${reason}）`)
    return getClient(host)
  })().finally(() => { rt.rotateChain = null })
  return rt.rotateChain
}

function tripBreaker(rt, host, reason) {
  rt.circuitUntil = Date.now() + CIRCUIT_COOLDOWN_MS
  rt.rotateFailStreak = 0
  hostLog(host, 'error', `熔断 ${Math.round(CIRCUIT_COOLDOWN_MS / 1000)}s（${reason}）`)
}
function circuitError(rt) {
  const e = new Error(`番茄上游熔断中，${Math.max(1, Math.ceil((rt.circuitUntil - Date.now()) / 1000))}s 后恢复`)
  e.status = 503
  return e
}

// 新设备：先注册 → 等 1.5s（跨集群同步窗口，实测全新设备首请求并发会空、预热 1 次后正常）
// → 串行打 1 次搜索确认可用；两次都失败就换一台
async function ensureWarm(rt, host) {
  let rotations = 0
  while (rt.needsWarm || !deviceWarmed()) {
    if (Date.now() < rt.circuitUntil) throw circuitError(rt)
    const c = getClient(host)
    const existed = !!deviceFileInfo().deviceId
    let ok = false
    for (let i = 0; i < 2 && !ok; i++) {
      try {
        await c.ensureGuest() // 无设备档案时这里会走 device_register
        if (!existed && i === 0) await sleep(WARMUP_DELAY_MS)
        await c.search('评书', { tab: 2, offset: 0, count: 1 })
        ok = true
      } catch (e) {
        hostLog(host, 'warn', `新设备预热失败 #${i + 1}（${deviceAgeText()}）: ${brief(e)}`)
        if (i === 0) await sleep(WARMUP_DELAY_MS)
      }
    }
    if (ok) {
      rt.needsWarm = false
      markOk(rt)
      hostLog(host, 'info', '新设备预热成功')
      return
    }
    if (++rotations > MAX_ROTATE_PER_CALL) { tripBreaker(rt, host, '新设备连续预热失败'); throw circuitError(rt) }
    await rotateDevice(rt, host, '新设备预热失败', { force: true })
  }
}

function enqueue(rt, fn) {
  const run = rt.queueTail.then(async () => {
    const wait = rt.lastUpstreamAt + MIN_GAP_MS + Math.random() * JITTER_MS - Date.now()
    if (wait > 0) await sleep(wait)
    try { return await fn() } finally { rt.lastUpstreamAt = Date.now() }
  })
  rt.queueTail = run.catch(() => {})
  return run
}
async function withClient(host, fn) {
  if (moduleDisposed) throw new Error('fanqie 插件实例已卸载（' + disposedReason + '）')
  const rt = runtime()
  // 整个过程占着队列：退避/预热期间不让其它请求插进来（同刻 ≥2 并发就是触发条件）
  return enqueue(rt, async () => {
    if (Date.now() < rt.circuitUntil) throw circuitError(rt)
    let staleRotated = false
    let emptyRetried = false
    let rotations = 0
    let transientLeft = TRANSIENT_RETRY_DELAYS.slice()
    for (;;) {
      // 1) 设备过期/久闲置 → 主动换新（不等这一发失败；不占失败冷却）
      if (!staleRotated) {
        const stale = deviceStaleness()
        if (stale.expired) {
          hostLog(host, 'warn', `${stale.reason}，主动换新设备`)
          try { await rotateDevice(rt, host, stale.reason, { force: true }) } catch {}
          staleRotated = true
        }
      }
      // 2) 新设备先预热再放业务请求
      const wasWarm = !rt.needsWarm && deviceWarmed()
      await ensureWarm(rt, host)
      if (!wasWarm) {
        // 预热本身就是一次上游请求，业务请求要再隔一个最小间隔
        rt.lastUpstreamAt = Date.now()
        await sleep(MIN_GAP_MS + Math.random() * JITTER_MS)
      }
      const c = getClient(host)
      try {
        const r = await fn(c)
        rt.rotateFailStreak = 0
        rt.circuitUntil = 0
        markOk(rt)
        return r
      } catch (e) {
        if (isDeviceBlockedError(e) && !emptyRetried) {
          emptyRetried = true
          hostLog(host, 'warn', `上游空响应（${deviceAgeText()}），${EMPTY_RETRY_DELAY_MS}ms 后同设备重试一次: ${brief(e)}`)
          await sleep(EMPTY_RETRY_DELAY_MS)
          continue
        }
        if (isTransientError(e) && transientLeft.length) {
          const d = transientLeft.shift()
          hostLog(host, 'warn', `上游瞬时错误，${d}ms 后同设备重试: ${brief(e)}`)
          await sleep(d)
          continue
        }
        // 走到这里：空响应重试后仍空 / 401·403 / code 110·100 / 瞬时错误退避耗尽 → 设备判死，换设备
        if (!isDeviceBlockedError(e) && !isAuthFailError(e) && !isTransientError(e)) throw e
        if (++rotations > MAX_ROTATE_PER_CALL) {
          tripBreaker(rt, host, '换设备后仍失败')
          throw e
        }
        // 连续换设备仍失败 → 不再造新设备，整机熔断（反复换设备本身会加重风控）
        if (rt.rotateFailStreak + 1 >= CIRCUIT_MAX_ROTATE_FAILS) {
          rt.rotateFailStreak++
          tripBreaker(rt, host, `连续 ${rt.rotateFailStreak} 次换设备后仍失败`)
          throw e
        }
        try {
          await rotateDevice(rt, host, brief(e))
        } catch (cooldownErr) {
          // 冷却期内不换设备：直接失败，别拿死设备反复打上游
          hostLog(host, 'warn', cooldownErr.message)
          throw e
        }
        rt.rotateFailStreak++
        emptyRetried = false
        transientLeft = TRANSIENT_RETRY_DELAYS.slice()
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
