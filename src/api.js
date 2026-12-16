// 业务 API：书架 / 进度 / 设置 + 静态托管 dist + SPA fallback。
// 保持对外三接口(search/chapters/audio)与 /healthz 完全不变。
import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import * as store from './store.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const DIST = process.env.WEB_DIST ? path.resolve(process.env.WEB_DIST) : path.join(ROOT, 'web', 'app', 'dist')
const LEGACY = path.join(ROOT, 'web', 'index.html')

function json(res, status, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) })
  res.end(body)
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const c of req) {
    size += c.length
    if (size > 1024 * 1024) throw new Error('请求体过大(>1MB)')
    chunks.push(c)
  }
  if (!chunks.length) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

// 章节标题回写：bookshelf item.chapters 只存 id -> title 映射（兼容数组/映射两种旧形态）
// 体积控制：最多 2000 条、单条标题截断 200 字、丢弃空标题
const CHAPTERS_MAX = 2000
const CHAPTER_TITLE_MAX = 200
function normChapters(raw) {
  const out = {}
  let n = 0
  const add = (id, title) => {
    if (n >= CHAPTERS_MAX) return
    const k = typeof id === 'string' ? id.trim() : (id == null ? '' : String(id).trim())
    let t = ''
    if (typeof title === 'string') t = title.trim()
    else if (title && typeof title === 'object' && typeof title.title === 'string') t = title.title.trim()
    if (!k || !t || out[k]) return
    out[k] = t.length > CHAPTER_TITLE_MAX ? t.slice(0, CHAPTER_TITLE_MAX) : t
    n++
  }
  if (Array.isArray(raw)) {
    for (const c of raw) if (c && typeof c === 'object') add(c.id, c.title)
  } else if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) add(k, v)
  }
  return out
}

// 对外书架响应不带 chapters（体积大且客户端用不到，避免列表与 localStorage 缓存膨胀）
function withoutChapters(item) {
  if (!item) return item
  const { chapters, ...rest } = item
  return rest
}

// 书架条目规范化：只保留白名单字段
function normBook(b) {
  if (!b || typeof b !== 'object' || !b.id) return null
  return {
    id: String(b.id),
    source: String(b.source || ''),
    title: String(b.title || ''),
    author: String(b.author || ''),
    cover: String(b.cover || ''),
    narrator: String(b.narrator || ''),
    chaptersCount: Number(b.chaptersCount || 0),
    description: String(b.description || ''),
    favorite: !!b.favorite,
    tags: Array.isArray(b.tags) ? b.tags.map(String) : [],
    addedAt: Number(b.addedAt || Date.now()),
    lastChapterId: b.lastChapterId ? String(b.lastChapterId) : '',
    lastPlayedAt: Number(b.lastPlayedAt || 0),
  }
}

// ---------- 书架 ----------
export async function bookshelf(method, q, req, res) {
  if (method === 'GET') {
    const data = await store.read('bookshelf.json')
    let items = data.items.slice()
    const fav = q.get('favorite')
    if (fav === '1') items = items.filter(i => i.favorite)
    const source = q.get('source')
    if (source) items = items.filter(i => i.source === source)
    const kw = (q.get('q') || '').trim().toLowerCase()
    if (kw) items = items.filter(i => i.title.toLowerCase().includes(kw) || i.author.toLowerCase().includes(kw))
    const tag = q.get('tag')
    if (tag) items = items.filter(i => i.tags.includes(tag))
    const sort = q.get('sort') || 'updated'
    items.sort((a, b) => (b.lastPlayedAt || b.addedAt) - (a.lastPlayedAt || a.addedAt))
    const offset = Math.max(0, Number(q.get('offset') || 0))
    const limit = Math.min(500, Math.max(1, Number(q.get('limit') || items.length || 1)))
    return json(res, 200, { items: items.slice(offset, offset + limit).map(withoutChapters), total: items.length })
  }

  if (method === 'POST') {
    const body = await readBody(req)
    const book = normBook(body)
    if (!book) return json(res, 400, { error: '缺 id' })
    const result = await store.update('bookshelf.json', cur => {
      const idx = cur.items.findIndex(i => i.id === book.id)
      if (idx >= 0) {
        // 幂等更新：保留 addedAt 与已缓存的章节标题映射，合并字段
        const prev = cur.items[idx]
        cur.items[idx] = { ...prev, ...book, addedAt: prev.addedAt, id: book.id, ...(prev.chapters ? { chapters: prev.chapters } : {}) }
      } else {
        cur.items.unshift(book)
      }
      return cur
    })
    const item = result.items.find(i => i.id === book.id)
    return json(res, 200, { item: withoutChapters(item) })
  }

  if (method === 'DELETE') {
    const id = q.get('id') || ''
    if (!id) return json(res, 400, { error: '缺 id' })
    await store.update('bookshelf.json', cur => {
      cur.items = cur.items.filter(i => i.id !== id)
      return cur
    })
    return json(res, 200, { ok: true })
  }

  return json(res, 405, { error: 'method not allowed' })
}

// PATCH /api/bookshelf/:id —— 由 apiRoute 解析 id 传入
export async function bookshelfPatch(id, req, res) {
  const body = await readBody(req)
  if (!id) return json(res, 400, { error: '缺 id' })
  const allowed = ['favorite', 'tags', 'title', 'lastChapterId', 'lastPlayedAt', 'chapters']
  const result = await store.update('bookshelf.json', cur => {
    const item = cur.items.find(i => i.id === id)
    if (!item) return cur
    for (const k of allowed) {
      if (!Object.prototype.hasOwnProperty.call(body, k)) continue
      if (k === 'chapters') {
        const norm = normChapters(body.chapters)
        if (Object.keys(norm).length) item.chapters = norm
        else delete item.chapters // 空对象 / 清空：删除字段，老数据不缓存也能正常工作
      } else item[k] = body[k]
    }
    return cur
  })
  const item = result.items.find(i => i.id === id)
  if (!item) return json(res, 404, { error: '书架无此书' })
  return json(res, 200, { item: withoutChapters(item) })
}

// ---------- 进度 ----------
export async function progress(method, q, req, res) {
  if (method === 'GET') {
    const data = await store.read('progress.json')
    const books = data.books || {}
    // /api/progress/continue：最近播放、未听完的
    const isContinue = q.get('continue') === '1'
    let list = Object.entries(books).map(([bookId, b]) => ({
      bookId,
      source: b.source || '',
      title: b.title || '',
      lastChapterId: b.lastChapterId || '',
      lastPlayedAt: b.lastPlayedAt || 0,
      chapter: b.chapters?.[b.lastChapterId] || null,
      percent: b.chapters?.[b.lastChapterId]?.percent || 0,
    }))
    if (isContinue) {
      list = list.filter(x => x.lastChapterId && x.percent < 98)
    }
    list.sort((a, b) => b.lastPlayedAt - a.lastPlayedAt)
    const limit = Math.min(200, Math.max(1, Number(q.get('limit') || (isContinue ? 10 : list.length || 1))))
    return json(res, 200, { items: list.slice(0, limit), total: list.length })
  }

  if (method === 'PUT') {
    const body = await readBody(req)
    const chapterId = String(body.chapterId || '')
    const bookId = String(body.bookId || '')
    if (!chapterId || !bookId) return json(res, 400, { error: '缺 chapterId / bookId' })
    const positionMs = Math.max(0, Number(body.positionMs || 0))
    const durationMs = Math.max(0, Number(body.durationMs || 0))
    const percent = durationMs > 0 ? Math.min(100, positionMs / durationMs * 100) : 0
    const result = await store.update('progress.json', cur => {
      const book = cur.books[bookId] || { source: '', title: '', chapters: {} }
      book.source = String(body.source || book.source || chapterId.split(':')[0])
      if (body.title) book.title = String(body.title)
      book.lastChapterId = chapterId
      book.lastPlayedAt = Date.now()
      book.chapters[chapterId] = {
        positionMs,
        durationMs,
        percent: Math.round(percent * 10) / 10,
        finished: !!body.finished || percent >= 98,
        playedAt: Date.now(),
      }
      cur.books[bookId] = book
      return cur
    })
    // 同步书架角标
    await store.update('bookshelf.json', cur => {
      const item = cur.items.find(i => i.id === bookId)
      if (item) { item.lastChapterId = chapterId; item.lastPlayedAt = Date.now() }
      return cur
    })
    return json(res, 200, { ok: true, percent: result.books[bookId].chapters[chapterId].percent })
  }

  if (method === 'DELETE') {
    const bookId = q.get('bookId') || ''
    if (!bookId) return json(res, 400, { error: '缺 bookId' })
    await store.update('progress.json', cur => { delete cur.books[bookId]; return cur })
    return json(res, 200, { ok: true })
  }

  return json(res, 405, { error: 'method not allowed' })
}

// 章节标题：只在本地书籍条目里有缓存时读（禁忌：不为标题发外部请求），拿不到留空
function chapterTitleOf(shelfItem, chapterId) {
  const cache = shelfItem?.chapters
  if (!cache) return ''
  if (Array.isArray(cache)) {
    const hit = cache.find(c => c && (c.id === chapterId || c.chapterId === chapterId))
    return hit?.title ? String(hit.title) : ''
  }
  if (typeof cache === 'object') {
    const hit = cache[chapterId]
    if (typeof hit === 'string') return hit
    return hit?.title ? String(hit.title) : ''
  }
  return ''
}

// ---------- 历史记录 ----------
// 把 progress.json 的 books.*.chapters 扁平化，按 playedAt 倒序；支持 limit/offset 与 ?finished=0/1
export async function history(method, q, req, res) {
  if (method !== 'GET') return json(res, 405, { error: 'method not allowed' })
  const data = await store.read('progress.json')
  const shelf = await store.read('bookshelf.json')
  const shelfById = new Map((shelf.items || []).map(i => [i.id, i]))
  const list = []
  for (const [bookId, b] of Object.entries(data.books || {})) {
    const s = shelfById.get(bookId)
    for (const [chapterId, c] of Object.entries(b.chapters || {})) {
      if (!c || typeof c !== 'object') continue
      list.push({
        bookId,
        source: b.source || s?.source || '',
        title: b.title || s?.title || '',
        chapterId,
        chapterTitle: chapterTitleOf(s, chapterId),
        positionMs: Number(c.positionMs || 0),
        durationMs: Number(c.durationMs || 0),
        percent: Number(c.percent || 0),
        finished: !!c.finished,
        playedAt: Number(c.playedAt || 0),
      })
    }
  }
  const fin = q.get('finished')
  let filtered = list
  if (fin === '1') filtered = list.filter(x => x.finished)
  else if (fin === '0') filtered = list.filter(x => !x.finished)
  filtered.sort((a, b) => b.playedAt - a.playedAt)
  const offset = Math.max(0, Number(q.get('offset') || 0))
  const limit = Math.min(200, Math.max(1, Number(q.get('limit') || filtered.length || 1)))
  return json(res, 200, { items: filtered.slice(offset, offset + limit), total: filtered.length })
}

// 单本进度查询：/api/progress/:bookId
export async function progressOne(bookId, res) {
  const data = await store.read('progress.json')
  const b = data.books[bookId]
  if (!b) return json(res, 404, { error: '无进度记录' })
  return json(res, 200, {
    book: { bookId, source: b.source, title: b.title, lastChapterId: b.lastChapterId, lastPlayedAt: b.lastPlayedAt },
    chapter: b.chapters?.[b.lastChapterId] || null,
    chapters: b.chapters || {},
  })
}

// ---------- 设置 ----------
export async function settings(method, req, res) {
  if (method === 'GET') {
    return json(res, 200, { settings: await store.read('settings.json') })
  }
  if (method === 'PUT') {
    const body = await readBody(req)
    const values = body.values || body
    const result = await store.update('settings.json', cur => {
      for (const group of ['playback', 'ui', 'network']) {
        if (values[group] && typeof values[group] === 'object') {
          cur[group] = { ...(cur[group] || {}), ...values[group] }
        }
      }
      return cur
    })
    return json(res, 200, { settings: result })
  }
  return json(res, 405, { error: 'method not allowed' })
}

// ---------- 静态托管 ----------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
}

async function serveFile(res, file, { cache = 'no-cache' } = {}) {
  let buf
  try { buf = await fs.readFile(file) }
  catch { return false }
  const ext = path.extname(file).toLowerCase()
  const etag = `W/"${buf.length}-${Math.floor(await fs.stat(file).then(s => s.mtimeMs))}"`
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': buf.length,
    'Cache-Control': cache,
    ETag: etag,
  })
  res.end(buf)
  return true
}

// 返回 true 表示已处理；false 表示不是静态请求
export async function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false
  // 已知网关接口绝不 fallback 成 HTML
  const API_PATHS = ['/healthz', '/sources', '/search', '/chapters', '/audio', '/audio/stream', '/audio/proxy', '/cover']
  if (API_PATHS.includes(pathname) || pathname.startsWith('/api/')) return false
  // dist 存在优先；否则回退旧 web/index.html 封面页
  let distExists = false
  try { await fs.access(path.join(DIST, 'index.html')); distExists = true } catch {}
  if (!distExists) {
    if (pathname === '/' || pathname === '/index.html') {
      await serveFile(res, LEGACY)
      return true
    }
    return false
  }
  // 静态文件：带扩展名的路径
  if (pathname !== '/' && path.extname(pathname)) {
    let decoded
    try { decoded = decodeURIComponent(pathname) } catch { return false }
    const resolved = path.resolve(DIST, '.' + decoded)
    if (!resolved.startsWith(DIST + path.sep)) { res.writeHead(403); res.end('Forbidden'); return true }
    if (path.basename(resolved).startsWith('.')) return false
    const hashed = /-[A-Za-z0-9_]{8,}\.[a-z0-9]+$/i.test(path.basename(resolved))
    const ok = await serveFile(res, resolved, { cache: hashed ? 'public, max-age=31536000, immutable' : 'no-cache' })
    if (ok) return true
    // 静态文件不存在 -> 404（不 fallback）
    return false
  }
  // SPA fallback：其余 GET 返回 index.html（登录页需免认证可见）
  await serveFile(res, path.join(DIST, 'index.html'), { cache: 'no-cache' })
  return true
}

// ---------- 统一分发：业务 API ----------
// 返回 true 表示已处理。pathname 已去掉 query。
export async function handleApi(method, pathname, q, req, res) {
  const p = pathname
  if (!p.startsWith('/api/')) return false

  if (p === '/api/bookshelf') { await bookshelf(method, q, req, res); return true }
  let m = p.match(/^\/api\/bookshelf\/([^/]+)$/)
  if (m && method === 'PATCH') { await bookshelfPatch(decodeURIComponent(m[1]), req, res); return true }

  if (p === '/api/history') { await history(method, q, req, res); return true }

  if (p === '/api/progress') { await progress(method, q, req, res); return true }
  m = p.match(/^\/api\/progress\/continue$/)
  if (m && method === 'GET') { q.set('continue', '1'); await progress('GET', q, req, res); return true }
  m = p.match(/^\/api\/progress\/([^/]+)$/)
  if (m && method === 'GET') { await progressOne(decodeURIComponent(m[1]), res); return true }

  if (p === '/api/settings') { await settings(method, req, res); return true }

  json(res, 404, { error: 'api not found' })
  return true
}

export { json }
