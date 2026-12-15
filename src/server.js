// 有声书网关宿主服务：对外三接口 search/chapters/audio + 健康检查
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PluginRegistry } from './registry.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const PORT = Number(process.env.PORT || 9528)
const HOST = process.env.HOST || '0.0.0.0'
// 网关对外 token（lxserver 连接时带 Bearer）；未设置则不校验（本地开发用）
const API_TOKEN = process.env.API_TOKEN || ''

const registry = new PluginRegistry(path.join(ROOT, 'plugins'))

function json(res, status, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) })
  res.end(body)
}

function parseQuery(req) {
  const u = new URL(req.url, 'http://localhost')
  return u.searchParams
}

function checkAuth(req) {
  if (!API_TOKEN) return true
  const h = req.headers.authorization || ''
  return h === 'Bearer ' + API_TOKEN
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
    if (!checkAuth(req)) return json(res, 401, { error: 'unauthorized' })
    const u = new URL(req.url, 'http://localhost')
    const q = u.searchParams

    if (u.pathname === '/healthz') return json(res, 200, { ok: true, plugins: registry.list().map(p => p.id) })
    if (u.pathname === '/sources') return json(res, 200, { sources: registry.list() })

    if (u.pathname === '/search') {
      const source = q.get('source') || ''
      const keyword = q.get('q') || q.get('keyword') || ''
      const page = Number(q.get('page') || 1)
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

    if (u.pathname === '/audio') return handleAudio(req, res, q)

    return json(res, 404, { error: 'not found' })
  } catch (e) {
    return json(res, 500, { error: e.message })
  }
})

await registry.loadAll()
server.listen(PORT, HOST, () => {
  console.log(`[gateway] listening on http://${HOST}:${PORT}`)
  console.log('[gateway] plugins:', registry.list().map(p => p.id).join(', ') || '(none)')
})
