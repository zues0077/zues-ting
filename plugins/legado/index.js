// legado 规则执行器插件（id: legado）
// 一个插件承载全部从 hub 拉到的「有声 + 免登录 + 非 Java 重依赖」legado 书源。
// 书 id 形如 <sid>:<bookUrl>，章节 id 形如 <sid>:<chapterUrl>，sid 是源的短 hash。
// 因此 lxserver 侧只需一个 gateway:legado 子源，不污染插件列表。

import crypto from 'node:crypto'
import {
  makeCtx, evalRule, evalListRule, parseHtml, decodeBody,
} from './lib/rule.js'
import { parseUrlSpec, parseHeaders, resolveUrl, renderUrlTemplate } from './lib/request.js'

// legado 规则常在 URL 后附加选项（如 ##$##,{"webView":true} 得到 url,{...}），统一剥离
function cleanUrl(raw, base) {
  const s = String(raw || '').trim()
  if (!s || s === '-') return ''
  return parseUrlSpec(s, { baseUrl: base || '' }).url
}
import { readCache, syncFromHub, startSync, registerHosts, syncState, stopSync, readCandidates } from './lib/sync.js'
import { readHealth, healthySids, runHealthRound, healthStatus as healthStatusImpl } from './lib/health.js'

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const MAX_RESULTS = 20
// lxserver 侧网关搜索超时 20s，这里必须留足余量：到点即返回已拿到的结果，不等慢源
const SEARCH_BUDGET_MS = 15000
const SEARCH_TIMEOUT_MS = 7000
const SEARCH_CONCURRENCY = 8

let hostRef = null
let sourcesById = new Map()
let loaded = false

// ---------- 源装载 ----------
async function ensureLoaded(host) {
  const cands = await readCandidates()
  const cache = await readCache()
  const pool = cands.sources.length ? cands.sources : cache.sources
  if (!loaded || sourcesById.size === 0) {
    rebuildIndex(pool) // 用候选池建索引，覆盖所有可能能听的源（健康筛选可能选中非精选源）
    loaded = true
  }
  if (host) registerHosts(host, pool)
  return pool
}

function rebuildIndex(sources) {
  sourcesById = new Map()
  for (const s of sources || []) sourcesById.set(s.sid, s)
}

function sourceOf(sid) {
  return sourcesById.get(String(sid || ''))
}

// ---------- 通用请求 ----------
async function httpGet(host, url, opts = {}) {
  const res = await host.request(url, { retries: 1, timeoutMs: 15000, followRedirect: true, allowRedirectHosts: true, ...opts })
  return res
}

// 发请求并把响应解析成规则上下文（json 或 html）
async function fetchCtx(host, url, opts = {}, extra = {}) {
  const headers = { 'User-Agent': DEFAULT_UA, ...(opts.headers || {}) }
  if (!headers.Referer && extra.referer) headers.Referer = extra.referer
  const res = await httpGet(host, url, {
    method: opts.method || 'GET',
    headers,
    body: opts.body,
  })
  if (res.status < 200 || res.status >= 400) throw new Error(`HTTP ${res.status} ${url}`)
  const charset = opts.charset || extra.charset || ''
  const text = decodeBody(res.buffer, charset)
  const ct = String(res.headers?.['content-type'] || '')
  let root = null
  let kind = 'html'
  const trimmed = text.trim()
  if (/json/i.test(ct) || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { root = JSON.parse(trimmed); kind = 'json' } catch { root = null }
  }
  if (root === null) { root = parseHtml(text); kind = 'html' }
  return { root, kind, text, url }
}

// ---------- search ----------
export async function search(keyword, page, host) {
  hostRef = host
  await ensureLoaded(host)
  // 候选池（全部可能能听的源）+ 健康结果：健康集合非空则只搜健康源，空则兜底用全部候选池
  const cands = await readCandidates()
  let list = cands.sources.length ? cands.sources : [...sourcesById.values()]
  const health = await readHealth()
  const healthy = healthySids(health)
  if (healthy.size) {
    const filtered = list.filter(s => healthy.has(s.sid))
    if (filtered.length) list = filtered // 健康列表有效才用；否则保留候选池兜底
  }
  if (!list.length) throw new Error('legado 源为空（hub 尚未同步）')
  const p = Math.max(1, Number(page) || 1)
  const books = []
  const deadline = Date.now() + SEARCH_BUDGET_MS
  // 并发 + 时间预算：既不能全串行（42 源太慢），也不能无上限等慢源（网关 20s 超时）
  const queue = list.slice()
  const workers = Array.from({ length: Math.min(SEARCH_CONCURRENCY, queue.length) }, async () => {
    while (queue.length && Date.now() < deadline) {
      const s = queue.shift()
      try {
        const r = await searchOne(s, keyword, p, host, SEARCH_TIMEOUT_MS)
        for (const b of r) if (books.length < MAX_RESULTS * 4) books.push(b)
      } catch (e) {
        host.log?.warn?.(`legado ${s.name} 搜索失败: ${e.message}`)
      }
    }
  })
  await Promise.all(workers)
  return { books: books.slice(0, MAX_RESULTS), total: books.length }
}

async function searchOne(s, keyword, page, host, timeoutMs = 12000) {
  const spec = buildSearchSpec(s, keyword, page)
  if (!spec.url) return []
  allowFor(host, spec.url)
  const ctx0 = { json: null }
  const res = await httpGet(host, spec.url, {
    method: spec.opts.method || 'GET',
    headers: { 'User-Agent': DEFAULT_UA, ...spec.headers, ...(spec.opts.headers || {}) },
    body: spec.opts.body,
    timeoutMs,
  })
  if (res.status < 200 || res.status >= 400) throw new Error(`HTTP ${res.status}`)
  const charset = spec.opts.charset || s.charset || ''
  const text = decodeBody(res.buffer, charset)
  const ct = String(res.headers?.['content-type'] || '')
  const trimmed = text.trim()
  let root = null, kind = 'html'
  if (/json/i.test(ct) || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { root = JSON.parse(trimmed); kind = 'json' } catch {}
  }
  if (root === null) { root = parseHtml(text); kind = 'html' }

  const rule = s.ruleSearch || {}
  const baseCtx = makeCtx({
    kind, root, html: text, baseUrl: spec.url, key: keyword, page,
    host, cache: host.cache, vars: {}, crypto: host.crypto,
    book: { bookUrl: s.url, bookSourceUrl: s.url },
  })

  const listRule = rule.bookList || ''
  if (!listRule) return []
  const items = await evalListRule(listRule, baseCtx)
  const out = []
  for (const item of items) {
    const itemCtx = makeCtx({
      kind: kind === 'json' ? 'json' : 'html',
      root: item,
      baseUrl: spec.url, key: keyword, page,
      host, cache: host.cache, vars: baseCtx.vars, crypto: host.crypto,
      book: { bookSourceUrl: s.url },
      ruleFields: rule,
      selfFallback: true,
    })
    // 每个字段独立求值：任一失败不影响其它字段
    const pick = async (k, dflt = '') => {
      try { return (await evalRule(rule[k], itemCtx)) || dflt } catch { return dflt }
    }
    const name = (await pick('name')).trim()
    let bookUrl = (await pick('bookUrl')).trim()
    // 相对 URL 以「当前搜索结果页」为基准（不能用站点首页，否则所有书都拼成首页→串书）
    bookUrl = cleanUrl(bookUrl, spec.url || s.url)
    if (!name && !bookUrl) continue
    // bookUrl 规则缺失/为空时用当前结果页兜底（保证同源不同书 id 仍不同：用书名做 opaque）
    if (!/^https?:\/\//i.test(bookUrl)) bookUrl = `${spec.url}#${name}`
    const cover = (await pick('coverUrl')).trim()
    const author = (await pick('author')).trim()
    const intro = (await pick('intro')).trim()
    const kindStr = (await pick('kind')).trim()
    const lastChapter = (await pick('lastChapter')).trim()
    const rawId = bookUrl || name
    out.push({
      id: `${s.sid}:${rawId}`,
      title: name || bookUrl,
      author,
      cover: /^https?:\/\//i.test(cover) ? cover : '',
      narrator: author,
      description: intro || '',
      kind: kindStr,
      lastChapter,
      chaptersCount: 0,
      sourceName: s.name,
    })
  }
  return out
}

function buildSearchSpec(s, keyword, page) {
  const raw = String(s.searchUrl || '').trim()
  if (!raw) return { url: '', opts: {}, headers: {} }
  // searchUrl 可能是 <js>…</js>（少数源），暂不支持，直接跳过
  if (/^<js>/i.test(raw)) return { url: '', opts: {}, headers: {} }
  const rendered = renderUrlTemplate(raw, { key: keyword, page, baseUrl: s.url, json: {} })
  const { url, opts } = parseUrlSpec(rendered, { baseUrl: s.url })
  return { url, opts, headers: parseHeaders(s.header) }
}

// ---------- chapters ----------
export async function chapters(bookId, host) {
  hostRef = host
  await ensureLoaded(host)
  const { sid, rest } = splitBookId(bookId)
  const s = sourceOf(sid)
  if (!s) throw new Error('legado 源不存在: ' + sid)
  const bookUrl = rest
  const info = await fetchBookInfo(s, bookUrl, host)

  // 目录 URL：优先 ruleToc/ruleBookInfo 的 tocUrl，否则用 bookUrl
  let tocUrl = info.tocUrl || bookUrl
  const ruleToc = s.ruleToc || {}
  let ctx = info.ctx
  let pageUrl = tocUrl
  const chapters = []
  const seen = new Set()

  // 多页目录：nextTocUrl 返回后续页 URL 列表
  for (let round = 0; round < 20; round++) {
    const r = await fetchPage(host, pageUrl, s, info.headers)
    const tocCtx = makeCtx({
      kind: r.kind, root: r.root, html: r.text, baseUrl: pageUrl,
      host, cache: host.cache, vars: info.vars, crypto: host.crypto,
      book: { ...info.book, bookUrl },
    })
    const listRule = ruleToc.chapterList || ''
    if (!listRule) break
    const items = await evalListRule(listRule, tocCtx)
    for (const item of items) {
      const cctx = makeCtx({
        kind: r.kind === 'json' ? 'json' : 'html', root: item, baseUrl: pageUrl,
        host, cache: host.cache, vars: tocCtx.vars, crypto: host.crypto,
        book: { ...info.book, bookUrl },
        ruleFields: ruleToc,
        selfFallback: true,
      })
      let title = ''
      let url = ''
      try { title = (await evalRule(ruleToc.chapterName, cctx)).trim() } catch {}
      try { url = (await evalRule(ruleToc.chapterUrl, cctx)).trim() } catch {}
      if (!title && !url) continue
      url = cleanUrl(url, pageUrl)
      // 章节 URL 可能为空/占位（如 "-"）：无有效 URL 时该章无法取链，直接跳过
      if (!/^https?:\/\//i.test(url)) continue
      const key = url
      if (seen.has(key)) continue
      seen.add(key)
      chapters.push({
        id: `${sid}:${url}`,
        title: title || url,
        chapterUrl: url,
      })
    }
    // nextTocUrl
    let next = []
    try {
      if (ruleToc.nextTocUrl) {
        const v = await evalRule(ruleToc.nextTocUrl, tocCtx)
        next = String(v || '').split('\n').map(x => x.trim()).filter(x => /^https?:\/\//i.test(x))
      }
    } catch {}
    if (!next.length) break
    pageUrl = next[0]
    if (pageUrl === tocUrl) break
    tocUrl = pageUrl
  }

  return {
    chapters: chapters.map(c => ({ id: c.id, title: c.title })),
    total: chapters.length,
    _raw: chapters,
  }
}

// 取书信息（bookUrl 页面 / ruleBookInfo）：返回 { book, tocUrl, vars, headers, ctx }
async function fetchBookInfo(s, bookUrl, host) {
  const headers = parseHeaders(s.header)
  allowFor(host, bookUrl)
  let page = await fetchPage(host, bookUrl, s, headers)
  const vars = {}
  let kind = page.kind
  let root = page.root
  let text = page.text
  const bi = s.ruleBookInfo || {}

  const mkCtx = () => makeCtx({
    kind, root, html: text, baseUrl: bookUrl,
    host, cache: host.cache, vars, crypto: host.crypto,
    book: { bookUrl, bookSourceUrl: s.url },
  })

  const book = { bookUrl, name: '', author: '', intro: '', cover: '', kind: '', lastChapter: '' }
  let ctx = mkCtx()
  for (const [field, ruleKey] of [['name', 'name'], ['author', 'author'], ['intro', 'intro'], ['cover', 'coverUrl'], ['kind', 'kind'], ['lastChapter', 'lastChapter']]) {
    if (!bi[ruleKey]) continue
    try { book[field] = (await evalRule(bi[ruleKey], ctx)).trim() } catch {}
  }
  // init：把 json 响应里某字段提升为根（很多 JSON 接口源）
  if (bi.init) {
    try {
      const sub = await evalRule(bi.init, ctx)
      if (sub) {
        try {
          const j = JSON.parse(sub)
          root = j; kind = 'json'
          ctx = mkCtx()
          for (const [field, ruleKey] of [['name', 'name'], ['author', 'author'], ['intro', 'intro'], ['cover', 'coverUrl'], ['kind', 'kind'], ['lastChapter', 'lastChapter']]) {
            if (!bi[ruleKey]) continue
            try { book[field] = (await evalRule(bi[ruleKey], ctx)).trim() } catch {}
          }
        } catch {}
      }
    } catch {}
  }
  // tocUrl
  let tocUrl = ''
  if (bi.tocUrl) {
    try { tocUrl = (await evalRule(bi.tocUrl, ctx)).trim() } catch {}
  }
  if (tocUrl && !/^https?:\/\//i.test(tocUrl)) tocUrl = resolveUrl(tocUrl, bookUrl)
  return { book, tocUrl, vars, headers, ctx, kind, root, text, page }
}

async function fetchPage(host, url, s, headers) {
  allowFor(host, url)
  const res = await httpGet(host, url, {
    headers: { 'User-Agent': DEFAULT_UA, ...(headers || {}) },
    timeoutMs: 15000,
  })
  if (res.status < 200 || res.status >= 400) throw new Error(`HTTP ${res.status} ${url}`)
  const charset = s.charset || ''
  const text = decodeBody(res.buffer, charset)
  const ct = String(res.headers?.['content-type'] || '')
  const trimmed = text.trim()
  let root = null, kind = 'html'
  if (/json/i.test(ct) || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { root = JSON.parse(trimmed); kind = 'json' } catch {}
  }
  if (root === null) { root = parseHtml(text); kind = 'html' }
  return { root, kind, text }
}

// ---------- audio ----------
export async function audio(chapterId, host) {
  hostRef = host
  await ensureLoaded(host)
  const { sid, rest } = splitBookId(chapterId)
  const s = sourceOf(sid)
  if (!s) throw new Error('legado 源不存在: ' + sid)
  const chapterUrl = rest
  const ruleContent = s.ruleContent || {}
  const headers = parseHeaders(s.header)

  // 章节 URL 本身就是媒体直链（喜马拉雅等源：content=@js:baseUrl）→ 直接返回，不再抓页面
  if (isMediaUrl(chapterUrl)) {
    allowFor(host, chapterUrl)
    return {
      url: chapterUrl,
      headers: headers.Referer ? { Referer: headers.Referer } : {},
      expiresAt: Date.now() + 30 * 60 * 1000,
    }
  }
  if (!ruleContent.content) throw new Error('legado 源无 content 规则: ' + s.name)
  allowFor(host, chapterUrl)

  const res = await httpGet(host, chapterUrl, {
    headers: { 'User-Agent': DEFAULT_UA, ...headers },
    timeoutMs: 15000,
  })
  if (res.status < 200 || res.status >= 400) throw new Error(`HTTP ${res.status} ${chapterUrl}`)
  const charset = s.charset || ''
  const text = decodeBody(res.buffer, charset)
  const ct = String(res.headers?.['content-type'] || '')
  const trimmed = text.trim()
  let root = null, kind = 'html'
  if (/json/i.test(ct) || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { root = JSON.parse(trimmed); kind = 'json' } catch {}
  }
  if (root === null) { root = parseHtml(text); kind = 'html' }

  const ctx = makeCtx({
    kind, root, html: text, baseUrl: chapterUrl,
    host, cache: host.cache, vars: {}, crypto: host.crypto,
    book: { bookUrl: '' },
    chapter: { title: '' },
  })
  let url = ''
  try { url = (await evalRule(ruleContent.content, ctx)).trim() } catch (e) { throw new Error('legado 取链失败: ' + e.message) }
  if (!url) throw new Error('legado 未取到音频地址')
  // 规则可能返回多行（多个候选），取第一个 http 链接
  const candidates = url.split('\n').map(x => x.trim()).filter(x => /^https?:\/\//i.test(x))
  let pick = candidates[0] || (/^https?:\/\//i.test(url) ? url : '')
  pick = cleanUrl(pick, chapterUrl)
  if (!pick) throw new Error('legado 取链结果不是合法 URL: ' + url.slice(0, 120))
  allowFor(host, pick)
  return {
    url: pick,
    headers: headers.Referer ? { Referer: headers.Referer } : {},
    expiresAt: Date.now() + 30 * 60 * 1000,
  }
}

// ---------- 单源体检（动态健康筛选用）----------
// 复用上面私有函数，对一条源跑 搜索→章节→音频 三段，只有拿到 http(s) 直链才算能听。
// 与 probe.js 的插件级探活不同：这里粒度是单个 legado 源（sid），供 health.js 调度。
export async function probeSource(s, keyword, host) {
  const stages = {}
  try {
    // 1) 搜索（复用 searchOne，单源、带超时）
    const books = await searchOne(s, keyword || '评书', 1, host, 7000)
    stages.search = { count: books.length }
    if (!books.length) throw new Error('搜索无结果')
    const rawId = String(books[0].id || '')
    const i = rawId.indexOf(':')
    const bookUrl = i < 0 ? rawId : rawId.slice(i + 1)

    // 2) 章节：复用 fetchBookInfo + fetchPage，只取目录首章，不翻多页（体检求快）
    const headers = parseHeaders(s.header)
    allowFor(host, bookUrl)
    const info = await fetchBookInfo(s, bookUrl, host)
    let pageUrl = info.tocUrl || bookUrl
    const page = await fetchPage(host, pageUrl, s, info.headers)
    const tocCtx = makeCtx({
      kind: page.kind, root: page.root, html: page.text, baseUrl: pageUrl,
      host, cache: host.cache, vars: info.vars, crypto: host.crypto,
      book: { ...info.book, bookUrl },
    })
    const items = await evalListRule(s.ruleToc?.chapterList || '', tocCtx)
    stages.chapters = { count: items.length }
    if (!items.length) throw new Error('无章节')
    const ch = items[0]
    const cctx = makeCtx({
      kind: page.kind === 'json' ? 'json' : 'html', root: ch, baseUrl: pageUrl,
      host, cache: host.cache, vars: tocCtx.vars, crypto: host.crypto,
      book: { ...info.book, bookUrl }, ruleFields: s.ruleToc, selfFallback: true,
    })
    let chapterUrl = ''
    try { chapterUrl = (await evalRule(s.ruleToc?.chapterUrl, cctx)).trim() } catch {}
    chapterUrl = cleanUrl(chapterUrl, pageUrl)
    if (!/^https?:\/\//i.test(chapterUrl)) throw new Error('章节URL无效')

    // 3) 音频：直接复用 audio()（内部会判媒体直链 / 抓页面 + eval content）
    const a = await audio(`${s.sid}:${chapterUrl}`, host)
    const okUrl = typeof a?.url === 'string' && /^https?:\/\//i.test(a.url)
    stages.audio = { ok: okUrl, sample: okUrl ? String(a.url).slice(0, 90) : '' }
    if (!okUrl) throw new Error('音频直链无效')
    return { ok: true, stages, err: '' }
  } catch (e) {
    return { ok: false, stages, err: e?.message || String(e) }
  }
}

function splitBookId(id) {
  const s = String(id || '')
  const i = s.indexOf(':')
  if (i < 0) return { sid: s, rest: '' }
  return { sid: s.slice(0, i), rest: s.slice(i + 1) }
}

// 判断一个 URL 是否本身就是媒体直链（喜马拉雅等源：章节 URL 直接就是 m4a，规则 content=@js:baseUrl）
function isMediaUrl(u) {
  return /\.(mp3|m4a|aac|m3u8|flac|ogg|wav|mp4|m4b)(\?|#|$)/i.test(String(u || ''))
}

// 规则求值产出的 URL 来自 hub 已筛选的源，运行时把它的域名加入本插件实例的白名单（否则 host 会拒绝）
function allowFor(host, url) {
  try {
    const h = new URL(url).hostname
    if (h && typeof host.allowHosts === 'function') host.allowHosts([h])
  } catch {}
}

// ---------- 生命周期 ----------
export async function init(host, manifest) {
  hostRef = host
  await ensureLoaded(host)
  const cache = await readCache()
  // 首次启动无缓存则立即拉；之后定时刷新
  if (!cache.sources.length) syncFromHub(host).catch(() => {})
  startSync(host)
  // 同步完成后异步跑一轮体检（不阻塞启动）；runHealth 内部会在候选池为空时跳过
  setTimeout(() => { runHealth(host).catch(() => {}) }, 3000).unref?.()
}

// ---------- 动态健康筛选对外入口（供管理 API 手动触发）----------
export async function runHealth(host) {
  const h = host || hostRef
  const cands = await readCandidates()
  if (!cands.sources.length) {
    // 候选池还没同步：先同步一次再体检
    await syncFromHub(h)
    const c2 = await readCandidates()
    if (!c2.sources.length) return { running: false, error: '候选池为空（hub 未同步）' }
  }
  const pool = (await readCandidates()).sources
  registerHosts(h, pool)
  return runHealthRound(pool, probeSource, h)
}

export async function healthStatus() { return healthStatusImpl() }

export async function shutdown() {
  stopSync()
}

export default { search, chapters, audio, probeSource, runHealth, healthStatus, init, shutdown }
