// 有声书网关宿主服务：对外三接口 search/chapters/audio + 健康检查
import http from 'node:http'
import httpsMod from 'node:https'
import path from 'node:path'
import crypto from 'node:crypto'
import fsSync from 'node:fs'
import { fileURLToPath } from 'node:url'
import './logger.js' // 先包装 console，后续日志都入环
import { PluginRegistry } from './registry.js'
import { hostAllowed } from './host.js'
import { makeAuth } from './auth.js'
import * as store from './store.js'
import * as api from './api.js'
import * as pluginApi from './plugin-api.js'
import * as accounts from './accounts.js'
import * as usersApi from './users-api.js'
import { handleCover } from './cover.js'
import * as searchCacheStore from './search-cache.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const PORT = Number(process.env.PORT || 9528)
const HOST = process.env.HOST || '0.0.0.0'
// 网关对外 token：设了则额外允许 Bearer 校验（与 Basic 二选一即可）
const API_TOKEN = process.env.API_TOKEN || ''
const auth = makeAuth()

const registry = new PluginRegistry(process.env.PLUGINS_DIR || path.join(ROOT, 'plugins'))

function json(res, status, obj) {
  if (res.headersSent) return // SSE/429 等已写出响应头时不再覆盖，避免 ERR_HTTP_HEADERS_SENT
  const body = JSON.stringify(obj)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) })
  res.end(body)
}

function parseQuery(req) {
  const u = new URL(req.url, 'http://localhost')
  return u.searchParams
}

// 搜索结果短缓存：上游（番茄等）对并发敏感且每次 1~2s，推荐页/多用户会重复搜同一关键词。
// 同 source+关键词+页 10 分钟内只打一次上游；并发去重让同时进来的请求共用一个 Promise（不叠加并发）。
// 落盘在 DATA_DIR/.search-cache（容器挂载卷内，重启后仍命中；不常驻内存）。失败不缓存。

// 解析请求身份（多账号）：返回 { ok, enabled, via, user }，user={id,username,role,sources}
async function identify(req) {
  const r = await auth.check(req)
  if (r.ok) return r
  if (API_TOKEN && (req.headers.authorization || '') === 'Bearer ' + API_TOKEN) {
    return { ok: true, enabled: true, via: 'api_token', user: { id: 'default', username: 'admin', role: 'admin', sources: [] } }
  }
  return r
}
// 兼容旧函数
function checkAuth(req) {
  const a = auth.check(req)
  if (a.ok) return true
  // 兼容Bearer token方式
  if (API_TOKEN && (req.headers.authorization || '') === 'Bearer ' + API_TOKEN) return true
  return false
}
// 稳定 ID 前缀：source:opaqueId。拆分时按第一个冒号
function splitId(id) {
  if (typeof id !== 'string' || !id.includes(':')) return { source: null, opaque: id }
  const i = id.indexOf(':')
  return { source: id.slice(0, i), opaque: id.slice(i + 1) }
}

// 本地音频直出：/audio/stream?source=<src>&chapter_id=<raw>&exp=<ts>&t=<hmac>
// 签发与校验用 .auth-secret 同款服务端密钥；只允许播放插件给出的已解密缓存文件（不读任意路径）
function checkStreamToken(src, chapterId, exp, t) {
  if (!t || !exp || Date.now() > Number(exp)) return false
  const sec = loadStreamSecret()
  const want = crypto.createHmac('sha256', sec).update(`${src}|${chapterId}|${exp}`).digest('base64url')
  const a = Buffer.from(String(t)), b = Buffer.from(want)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}
let _streamSec = null
function loadStreamSecret() {
  if (_streamSec) return _streamSec
  try { _streamSec = fsSync.readFileSync(accounts.paths.SECRET_FILE) } catch { _streamSec = crypto.randomBytes(32) }
  return _streamSec
}
function makeStreamUrl(src, chapterId, base) {
  const exp = Date.now() + 2 * 3600 * 1000
  const sec = loadStreamSecret()
  const t = crypto.createHmac('sha256', sec).update(`${src}|${chapterId}|${exp}`).digest('base64url')
  return `${base || ''}/audio/stream?source=${encodeURIComponent(src)}&chapter_id=${encodeURIComponent(chapterId)}&exp=${exp}&t=${t}`
}

// 直出本地文件 + Range 支持
async function serveLocalAudio(req, res, file) {
  let st
  try { st = await fsSync.promises.stat(file) } catch { return json(res, 404, { error: '音频缓存不存在' }) }
  if (!st.isFile() || st.size <= 0) return json(res, 404, { error: '音频缓存为空' })
  const total = st.size
  const range = req.headers.range
  const head = {
    'Content-Type': 'audio/mp4',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=3600',
  }
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim())
    if (!m) { res.writeHead(416, { ...head, 'Content-Range': `bytes */${total}` }); return res.end() }
    let start = m[1] === '' ? null : Number(m[1])
    let end = m[2] === '' ? null : Number(m[2])
    if (start === null && end !== null) { start = Math.max(0, total - end); end = total - 1 }
    else if (start === null) { start = 0; end = total - 1 }
    else if (end === null || end >= total) end = total - 1
    if (start > end || start >= total) { res.writeHead(416, { ...head, 'Content-Range': `bytes */${total}` }); return res.end() }
    res.writeHead(206, {
      ...head,
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': end - start + 1,
    })
    if (req.method === 'HEAD') return res.end()
    fsSync.createReadStream(file, { start, end }).pipe(res)
    return
  }
  res.writeHead(200, { ...head, 'Content-Length': total })
  if (req.method === 'HEAD') return res.end()
  fsSync.createReadStream(file).pipe(res)
}

// audio 支持三种返回：{url,headers,expiresAt} JSON，或 302 重定向（?redirect=1），或插件解密本地文件 localFile（返回 localUrl 指向 /audio/stream）
// 第四个字段 proxyUrl：对浏览器 UA 敏感的上游（如荔枝 FM：CDN 只认 okhttp UA）可让客户端改走 /audio/proxy 由网关带 headers 回源
async function handleAudio(req, res, q) {
  const raw = q.get('chapter_id') || q.get('id') || ''
  const { source, opaque } = splitId(raw)
  const src = source || q.get('source')
  if (!src) return json(res, 400, { error: '缺 source（或在 chapter_id 中用 source: 前缀）' })
  const rec = registry.get(src)
  if (!rec) return json(res, 404, { error: '未知 source: ' + src })

  try {
    const result = await rec.impl.audio(opaque, rec.host)
    if (!result) return json(res, 502, { error: '插件未返回音频地址', source: src })
    if (result.localFile) {
      // 本地解密文件（如番茄）：签发 2 小时流地址；?redirect=1 直接 302 到该流地址
      const streamUrl = makeStreamUrl(src, raw, '')
      if (q.get('redirect') === '1') { res.writeHead(302, { Location: streamUrl }); return res.end() }
      return json(res, 200, { url: streamUrl, localUrl: streamUrl, headers: {}, expiresAt: Date.now() + 2 * 3600 * 1000, source: src, contentType: result.contentType || 'audio/mp4', codec: result.codec || '', duration: result.duration || 0 })
    }
    if (!result.url) return json(res, 502, { error: '插件未返回音频地址', source: src })
    // 网关统一试听/付费护栏：部分第三方书源只返回试听片段却在 chapter 元数据里标 free，
    // 若直接透传会被 lxserver 误当免费整集缓存。命中 audiopay/buy_key、_preview_/trial/sample 一律拒绝。
    const outUrl = String(result.url || '')
    if (/audiopay\/[^\s]*buy_key=|\/_preview_|\/trial|\/sample/i.test(decodeURIComponent(outUrl))) {
      return json(res, 502, { error: '该章仅试听或需付费，禁止作为免费整集返回', source: src })
    }
    if (q.get('redirect') === '1') {
      res.writeHead(302, { Location: result.url })
      return res.end()
    }
    // 插件声明 proxy:true 时附带 proxyUrl（网关代理地址），客户端优先用它播放
    const proxyUrl = result.proxy ? makeProxyUrl(src, opaque, '') : ''
    return json(res, 200, {
      url: result.url,
      headers: result.headers || {},
      expiresAt: result.expiresAt || null,
      source: src,
      ...(proxyUrl ? { proxyUrl } : {}),
    })
  } catch (e) {
    return json(res, 502, { error: e.message, source: src })
  }
}

// 通用音频上游代理：/audio/proxy?source=<src>&chapter_id=<raw>
// 适用于上游只认特定 UA/Referer 的源（荔枝FM CDN 仅 okhttp UA 放行）：
// 调插件 audio() 拿 {url, headers}，由网关带 headers 向上游流式回源，透传 Range/状态码/长度等。
// 与 /audio 相同走鉴权（Basic/Bearer/Cookie）与音源权限；只用插件给定 URL（不接收客户端传入地址，防开放代理）。
function makeProxyUrl(src, chapterId, base) {
  return `${base || ''}/audio/proxy?chapter_id=${encodeURIComponent(`${src}:${chapterId}`)}`
}

async function handleAudioProxy(req, res, q) {
  const raw = q.get('chapter_id') || q.get('id') || ''
  const { source, opaque } = splitId(raw)
  const src = source || q.get('source')
  if (!src) return json(res, 400, { error: '缺 source（或在 chapter_id 中用 source: 前缀）' })
  const rec = registry.get(src)
  if (!rec) return json(res, 404, { error: '未知 source: ' + src })
  let result
  try {
    result = await rec.impl.audio(opaque, rec.host)
  } catch (e) {
    return json(res, 502, { error: e.message, source: src })
  }
  if (!result?.url) return json(res, 502, { error: '插件未返回音频地址', source: src })
  let target
  try { target = new URL(result.url) } catch { return json(res, 502, { error: '插件返回的音频地址非法', source: src }) }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return json(res, 502, { error: '音频地址协议不支持', source: src })
  // 域名白名单：必须在插件 manifest.permissions.network 内（防插件 bug 造成 SSRF/开放代理）
  // 插件若声明了动态白名单（host.allowHosts，如 legado 从 hub 拉到的源），一并放行
  const allowList = typeof rec.host?.allowedHosts === 'function' ? rec.host.allowedHosts() : (rec.manifest?.permissions?.network || [])
  if (!hostAllowed(result.url, allowList)) {
    return json(res, 403, { error: '音频域名不在插件白名单: ' + target.hostname, source: src })
  }

  const headers = {}
  for (const [k, v] of Object.entries(result.headers || {})) {
    if (typeof v === 'string' && v) headers[k] = v
  }
  // 透传 Range（浏览器拖动）
  const range = req.headers?.range
  if (range && /^bytes=\d*-\d*$/i.test(String(range).trim())) headers.Range = String(range).trim()

  const lib = target.protocol === 'https:' ? httpsMod : http
  const PROXY_TIMEOUT_MS = Number(process.env.AUDIO_PROXY_TIMEOUT_MS || 30000)
  let done = false
  const up = lib.request(target, {
    method: 'GET', // 一律上游 GET（HEAD 由本端直接裁剪响应头，避免部分 CDN HEAD 行为差异）
    headers,
    timeout: PROXY_TIMEOUT_MS,
    rejectUnauthorized: false,
  }, upRes => {
    if (done) { upRes.resume(); return }
    done = true
    if (res.headersSent) { upRes.resume(); return }
    const status = upRes.statusCode || 502
    if (status !== 200 && status !== 206) {
      // 上游错误：读少量正文给明确错误，不原样透传上游 HTML（可能含 CDN 信息）
      const chunks = []; let size = 0
      upRes.on('data', c => { if (size < 4096) { chunks.push(Buffer.from(c)); size += c.length } })
      upRes.on('end', () => {
        const peek = Buffer.concat(chunks).toString('utf8').replace(/\s+/g, ' ').slice(0, 160)
        json(res, 502, { error: `上游音频返回 HTTP ${status}`, source: src, upstreamStatus: status, upstreamBody: peek })
      })
      upRes.on('error', () => json(res, 502, { error: `上游音频返回 HTTP ${status}`, source: src, upstreamStatus: status }))
      return
    }
    const outHeaders = {}
    for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) {
      if (upRes.headers[k]) outHeaders[k] = upRes.headers[k]
    }
    if (!outHeaders['content-type']) outHeaders['content-type'] = 'application/octet-stream'
    outHeaders['Cache-Control'] = 'private, max-age=300'
    res.writeHead(status, outHeaders)
    if (req.method === 'HEAD') { upRes.destroy(); return res.end() }
    upRes.pipe(res)
    upRes.on('error', () => { try { res.destroy() } catch {} })
  })
  up.on('timeout', () => { if (!done) { done = true; json(res, 504, { error: '上游音频代理超时', source: src }) } up.destroy() })
  up.on('error', e => { if (!done) { done = true; json(res, 502, { error: '上游音频连接失败: ' + e.message, source: src }) } })
  // 客户端断开时中止上游流（避免大文件空转）；监听 res 的 close，正常结束时 writableEnded=true 不会误杀
  res.on('close', () => { if (!res.writableEnded) { try { up.destroy() } catch {} } })
  up.end()
}

// 本地流直出（/audio/stream）：验签后调插件 audio 取 localFile 再 Range 输出
async function handleAudioStream(req, res, q) {
  const raw = q.get('chapter_id') || ''
  const { source, opaque } = splitId(raw)
  const src = source || q.get('source')
  const exp = q.get('exp') || ''
  const t = q.get('t') || ''
  if (!src || !raw) return json(res, 400, { error: '缺 source/chapter_id' })
  // 校验时 chapter_id 是「带 source 前缀的完整 id」（makeStreamUrl 签发用 raw）
  if (!checkStreamToken(src, raw, exp, t)) return json(res, 403, { error: '流地址无效或已过期' })
  const rec = registry.get(src)
  if (!rec) return json(res, 404, { error: '未知 source: ' + src })
  try {
    const result = await rec.impl.audio(opaque, rec.host)
    if (!result?.localFile) return json(res, 502, { error: '插件未返回本地音频' })
    return serveLocalAudio(req, res, result.localFile)
  } catch (e) {
    return json(res, 502, { error: e.message, source: src })
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://localhost')
    const q = u.searchParams

    // 健康检查免认证，供容器 healthcheck / 探针使用
    if (u.pathname === '/healthz') return json(res, 200, { ok: true, plugins: registry.list().map(p => p.id) })

    // 静态资源 / SPA fallback（免认证，登录页可见）；已知接口由 serveStatic 内部跳过
    // /audio/stream 必须绕过 serveStatic（它已在 API_PATHS 里，但 auth 走签名验签不走登录）
    const handled = await api.serveStatic(req, res, u.pathname)
    if (handled) return

    // 本地音频流（签名直出，免登录但验 HMAC 签名）：/audio/stream?source=&chapter_id=&exp=&t=
    if (u.pathname === '/audio/stream') {
      return handleAudioStream(req, res, q)
    }

    // 封面代理（免登录，白名单域名 + 只允许 GET）：/cover?u=<第三方封面URL>；HEIC 转 JPEG 并缓存
    if (u.pathname === '/cover') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method not allowed' })
      return handleCover(req, res, q.get('u') || '')
    }

    // 业务 API（书架/进度/设置 + 插件管理）需认证
    // 多账号：认证后解析出身份，在 withUser(uid) 上下文里执行业务读写（数据目录隔离）
    const ident = await identify(req)
    if (u.pathname.startsWith('/api/auth/')) {
      const handled = await usersApi.handleAuthApi(req.method, u.pathname, q, req, res, ident)
      if (handled) return
      return json(res, 404, { error: 'api not found' })
    }
    if (u.pathname.startsWith('/api/')) {
      if (!ident.ok) return auth.challenge(res)
      const userId = ident.user?.id || 'default'
      return store.withUser(userId, async () => {
        const handledByUsers = await usersApi.handleUsersApi(req.method, u.pathname, q, req, res, ident)
        if (handledByUsers) return
        if (u.pathname.startsWith('/api/plugins') || u.pathname.startsWith('/api/logs')) {
          if (ident.enabled && ident.user?.role !== 'admin') return json(res, 403, { error: '需要管理员权限' })
          const handledByPlugin = await pluginApi.handlePluginApi(req.method, u.pathname, q, req, res, { registry })
          if (handledByPlugin) return
          return json(res, 404, { error: 'api not found' })
        }
        await api.handleApi(req.method, u.pathname, q, req, res, ident)
      })
    }
    if (!ident.ok) return auth.challenge(res)
    const userId = ident.user?.id || 'default'
    return store.withUser(userId, async () => {
      if (u.pathname === '/sources') {
        const all = registry.list()
        const list = ident.enabled && ident.user?.role !== 'admin'
          ? all.filter(s => (ident.user?.sources || []).includes(s.id))
          : all
        return json(res, 200, { sources: list })
      }

      if (u.pathname === '/search') {
        const source = q.get('source') || ''
        const keyword = q.get('q') || q.get('keyword') || ''
        const page = Number(q.get('page') || 1)
        if (ident.enabled && ident.user?.role !== 'admin' && !(ident.user?.sources || []).includes(source)) {
          return json(res, 403, { error: '无权访问该音源' })
        }
        const rec = registry.get(source)
        if (!rec) return json(res, 404, { error: '未知 source: ' + source })
        const cacheKey = searchCacheStore.searchCacheKey(source, keyword, page)
        const cached = await searchCacheStore.get(cacheKey)
        if (cached) {
          const books = cached.books.map(b => ({ ...b, id: `${source}:${b.id}`, source }))
          return json(res, 200, { books, total: cached.total, source, page, cached: true })
        }
        try {
          let pending = searchCacheStore.getInflight(cacheKey)
          if (!pending) {
            pending = Promise.resolve().then(() => rec.impl.search(keyword, page, rec.host)).then(async result => {
              // 存不带 source 前缀的原始结果，返回时再按当前请求拼前缀（与既有行为一致）
              const raw = { books: result.books || [], total: result.total ?? (result.books || []).length }
              await searchCacheStore.set(cacheKey, raw)
              return raw
            })
            searchCacheStore.setInflight(cacheKey, pending)
          }
          const result = await pending
          // 给每本书的 id 加 source 前缀，保证跨源唯一；并带上 source 字段（书架按源/角标展示用）
          const books = (result.books || []).map(b => ({ ...b, id: `${source}:${b.id}`, source }))
          return json(res, 200, { books, total: result.total ?? books.length, source, page })
        } catch (e) {
          return json(res, 502, { error: e.message, source })
        }
      }

      if (u.pathname === '/chapters') {
        const raw = q.get('book_id') || q.get('id') || ''
        const { source, opaque } = splitId(raw)
        const src = source || q.get('source')
        if (!src) return json(res, 400, { error: '缺 source' })
        if (ident.enabled && ident.user?.role !== 'admin' && !(ident.user?.sources || []).includes(src)) {
          return json(res, 403, { error: '无权访问该音源' })
        }
        const rec = registry.get(src)
        if (!rec) return json(res, 404, { error: '未知 source: ' + src })
        try {
          const result = await rec.impl.chapters(opaque, rec.host)
          // D10：宿主层可选 access 字段，向后兼容；无显式付费信号时默认 unknown，
          // 绝不冒充 free（fanqie/lrts/legado 不产 free 字段），由 lxserver 契约侧保守处理。
          const chapters = (result.chapters || []).map(c => {
            const out = { ...c, id: `${src}:${c.id}` }
            if (out.access) return out
            if (out.free === true) out.access = 'free'
            else if (out.free === false || out.isPaid === true || out.isPay === true || Number(out.price) > 0) out.access = 'paid'
            else if (out.isPreview === true || out.preview === true || Number(out.sampleDuration || out.previewDuration || out.tryDuration) > 0) out.access = 'preview'
            else out.access = 'unknown'
            return out
          })
          return json(res, 200, { chapters, total: result.total ?? chapters.length, source: src })
        } catch (e) {
          return json(res, 502, { error: e.message, source: src })
        }
      }

      if (u.pathname === '/audio') {
        const raw = q.get('chapter_id') || q.get('id') || ''
        const { source } = splitId(raw)
        const src = source || q.get('source')
        if (ident.enabled && ident.user?.role !== 'admin' && src && !(ident.user?.sources || []).includes(src)) {
          return json(res, 403, { error: '无权访问该音源' })
        }
        return handleAudio(req, res, q)
      }

      // 通用音频上游代理（GET/HEAD）：与 /audio 同样鉴权；浏览器 <audio> 同源请求靠登录 Cookie 通过
      if (u.pathname === '/audio/proxy') {
        if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method not allowed' })
        const raw = q.get('chapter_id') || q.get('id') || ''
        const { source } = splitId(raw)
        const src = source || q.get('source')
        if (ident.enabled && ident.user?.role !== 'admin' && src && !(ident.user?.sources || []).includes(src)) {
          return json(res, 403, { error: '无权访问该音源' })
        }
        return handleAudioProxy(req, res, q)
      }

      return json(res, 404, { error: 'not found' })
    })
  } catch (e) {
    return json(res, 500, { error: e.message })
  }
})

await accounts.initAccounts()
await store.init()
await registry.loadAll()
server.listen(PORT, HOST, () => {
  console.log(`[gateway] listening on http://${HOST}:${PORT}`)
  console.log('[gateway] version:', '0.4.0-dev', 'node:', process.version)
  console.log('[gateway] plugins:', registry.list().map(p => p.id).join(', ') || '(none)')
  console.log('[gateway] data dir:', store.paths.DATA_DIR)
})
