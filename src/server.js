// 有声书网关宿主服务：对外三接口 search/chapters/audio + 健康检查
import http from 'node:http'
import path from 'node:path'
import crypto from 'node:crypto'
import fsSync from 'node:fs'
import { fileURLToPath } from 'node:url'
import './logger.js' // 先包装 console，后续日志都入环
import { PluginRegistry } from './registry.js'
import { makeAuth } from './auth.js'
import * as store from './store.js'
import * as api from './api.js'
import * as pluginApi from './plugin-api.js'
import * as accounts from './accounts.js'
import * as usersApi from './users-api.js'
import { handleCover } from './cover.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const PORT = Number(process.env.PORT || 9528)
const HOST = process.env.HOST || '0.0.0.0'
// 网关对外 token：设了则额外允许 Bearer 校验（与 Basic 二选一即可）
const API_TOKEN = process.env.API_TOKEN || ''
const auth = makeAuth()

const registry = new PluginRegistry(path.join(ROOT, 'plugins'))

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
// 同 source+关键词+页 10 分钟内只打一次上游；in-flight 去重让同时进来的请求共用一个 Promise（不叠加并发）。
// 只缓存成功结果，失败不缓存；重启清空（内存，不落盘）。
const SEARCH_CACHE_TTL_MS = Number(process.env.SEARCH_CACHE_TTL_MS || 10 * 60 * 1000)
const SEARCH_CACHE_MAX = 500
const searchCache = new Map() // key -> {at, result}
const searchInflight = new Map() // key -> Promise<result>
function normalizeKeyword(k) { return String(k || '').trim().replace(/\s+/g, ' ').toLowerCase() }
function searchCacheKey(source, keyword, page) { return `${source}|${page}|${normalizeKeyword(keyword)}` }
function searchCacheGet(key) {
  const e = searchCache.get(key)
  if (!e) return null
  if (Date.now() - e.at > SEARCH_CACHE_TTL_MS) { searchCache.delete(key); return null }
  // LRU：命中挪到末尾
  searchCache.delete(key); searchCache.set(key, e)
  return e.result
}
function searchCacheSet(key, result) {
  searchCache.delete(key); searchCache.set(key, { at: Date.now(), result })
  while (searchCache.size > SEARCH_CACHE_MAX) {
    const k = searchCache.keys().next().value
    searchCache.delete(k)
  }
}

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
    if (q.get('redirect') === '1') {
      res.writeHead(302, { Location: result.url })
      return res.end()
    }
    return json(res, 200, {
      url: result.url,
      headers: result.headers || {},
      expiresAt: result.expiresAt || null,
      source: src,
    })
  } catch (e) {
    return json(res, 502, { error: e.message, source: src })
  }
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
        const cacheKey = searchCacheKey(source, keyword, page)
        const cached = searchCacheGet(cacheKey)
        if (cached) {
          const books = cached.books.map(b => ({ ...b, id: `${source}:${b.id}`, source }))
          return json(res, 200, { books, total: cached.total, source, page, cached: true })
        }
        try {
          let pending = searchInflight.get(cacheKey)
          if (!pending) {
            pending = Promise.resolve().then(() => rec.impl.search(keyword, page, rec.host)).then(result => {
              // 存不带 source 前缀的原始结果，返回时再按当前请求拼前缀（与既有行为一致）
              const raw = { books: result.books || [], total: result.total ?? (result.books || []).length }
              searchCacheSet(cacheKey, raw)
              return raw
            }).finally(() => searchInflight.delete(cacheKey))
            searchInflight.set(cacheKey, pending)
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
          const chapters = (result.chapters || []).map(c => ({ ...c, id: `${src}:${c.id}` }))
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
