// 有声书网关宿主服务：对外三接口 search/chapters/audio + 健康检查
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import './logger.js' // 先包装 console，后续日志都入环
import { PluginRegistry } from './registry.js'
import { makeAuth } from './auth.js'
import * as store from './store.js'
import * as api from './api.js'
import * as pluginApi from './plugin-api.js'
import * as accounts from './accounts.js'
import * as usersApi from './users-api.js'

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

// audio 支持两种返回：{url,headers,expiresAt} JSON，或 302 重定向（?redirect=1）
async function handleAudio(req, res, q) {
  const raw = q.get('chapter_id') || q.get('id') || ''
  const { source, opaque } = splitId(raw)
  const src = source || q.get('source')
  if (!src) return json(res, 400, { error: '缺 source（或在 chapter_id 中用 source: 前缀）' })
  const rec = registry.get(src)
  if (!rec) return json(res, 404, { error: '未知 source: ' + src })

  try {
    const result = await rec.impl.audio(opaque, rec.host)
    if (!result || !result.url) return json(res, 502, { error: '插件未返回音频地址', source: src })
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

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://localhost')
    const q = u.searchParams

    // 健康检查免认证，供容器 healthcheck / 探针使用
    if (u.pathname === '/healthz') return json(res, 200, { ok: true, plugins: registry.list().map(p => p.id) })

    // 静态资源 / SPA fallback（免认证，登录页可见）；已知接口由 serveStatic 内部跳过
    const handled = await api.serveStatic(req, res, u.pathname)
    if (handled) return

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
        try {
          const result = await rec.impl.search(keyword, page, rec.host)
          // 给每本书的 id 加 source 前缀，保证跨源唯一
          const books = (result.books || []).map(b => ({ ...b, id: `${source}:${b.id}` }))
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
