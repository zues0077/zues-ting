// legado 插件真实链路验证：hub 同步 -> 逐源 search/chapters/audio 统计
// 跑法：node test/legado_live_test.js [关键词] [源名过滤]
import { makeHost } from '../src/host.js'
import * as store from '../src/store.js'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const __dir = path.dirname(fileURLToPath(import.meta.url))
process.env.DATA_DIR = process.env.DATA_DIR || path.resolve(__dir, '../data/.legado-live')
await store.init()

const manifest = JSON.parse(await fs.readFile(new URL('../plugins/legado/manifest.json', import.meta.url), 'utf8'))
const host = makeHost('legado', manifest, { config: { hubUrl: process.env.LEGADO_HUB_URL || '' } })
host.log = { info: (...a) => console.log('  [host]', ...a), warn: (...a) => console.log('  [warn]', ...a), error: (...a) => console.log('  [err]', ...a) }
const impl = await import('../plugins/legado/index.js')
await impl.init(host, manifest)

const syncMod = await import('../plugins/legado/lib/sync.js')
let cache = await syncMod.readCache()
if (!cache.sources.length) {
  if (!process.env.LEGADO_HUB_URL) {
    console.log('跳过首次同步：请设置 LEGADO_HUB_URL 环境变量（测试不写死内网地址）')
  } else {
    console.log('首次同步 hub ...')
    const r = await syncMod.syncFromHub(host)
    console.log('同步结果:', JSON.stringify(r))
  }
  cache = await syncMod.readCache()
}
console.log(`本地 legado 源：${cache.sources.length} 条`)

const kw = process.argv[2] || '评书'
const only = process.argv[3] || ''
const list = only ? cache.sources.filter(s => s.name.includes(only)) : cache.sources
console.log(`测试关键词「${kw}」，源 ${list.length} 条\n`)

// 逐个源跑 search（串行，避免上游限流），记录耗时/结果数
const summary = { searchOk: 0, searchEmpty: 0, searchErr: 0, chaptersOk: 0, chaptersErr: 0, audioOk: 0, audioErr: 0 }
const rows = []
for (const s of list) {
  const t0 = Date.now()
  let books = []
  try {
    // 直接调用内部 searchOne 等价路径：用插件 search 会合并全部源，这里用单源测试
    const r = await searchSingle(s, kw)
    books = r
    if (books.length) summary.searchOk++; else summary.searchEmpty++
  } catch (e) {
    summary.searchErr++
    rows.push({ name: s.name, stage: 'search', err: e.message, ms: Date.now() - t0 })
    continue
  }
  if (!books.length) { rows.push({ name: s.name, stage: 'search', err: '空结果', ms: Date.now() - t0 }); continue }
  // chapters
  let chs = []
  try {
    const r = await impl.chapters(books[0].id, host)
    chs = r.chapters || []
    if (chs.length) summary.chaptersOk++; else summary.chaptersErr++
  } catch (e) {
    summary.chaptersErr++
    rows.push({ name: s.name, stage: 'chapters', err: e.message, ms: Date.now() - t0, book: books[0].title })
    continue
  }
  if (!chs.length) { rows.push({ name: s.name, stage: 'chapters', err: '无章节', ms: Date.now() - t0 }); continue }
  // audio
  try {
    const a = await impl.audio(chs[0].id, host)
    if (a?.url) summary.audioOk++; else summary.audioErr++
    rows.push({ name: s.name, stage: a?.url ? 'OK' : 'audio-empty', ms: Date.now() - t0, book: books[0].title, chapters: chs.length, audio: a?.url || '' })
  } catch (e) {
    summary.audioErr++
    rows.push({ name: s.name, stage: 'audio', err: e.message, ms: Date.now() - t0, book: books[0].title, chapters: chs.length })
  }
}

async function searchSingle(s, keyword) {
  // 复制插件内部 searchOne 逻辑的轻量版：直接请求 searchUrl + 规则求值
  const { makeCtx, evalRule, evalListRule, parseHtml, decodeBody } = await import('../plugins/legado/lib/rule.js')
  const { parseUrlSpec, parseHeaders, resolveUrl, renderUrlTemplate } = await import('../plugins/legado/lib/request.js')
  const raw = String(s.searchUrl || '')
  if (!raw || /^<js>/i.test(raw)) throw new Error('searchUrl 不支持')
  const rendered = renderUrlTemplate(raw, { key: keyword, page: 1, baseUrl: s.url, json: {} })
  const { url, opts } = parseUrlSpec(rendered, { baseUrl: s.url })
  const headers = parseHeaders(s.header)
  try { host.allowHosts([new URL(url).hostname]) } catch {}
  const res = await host.request(url, {
    method: opts.method || 'GET',
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36', ...headers, ...(opts.headers || {}) },
    body: opts.body, timeoutMs: 12000, retries: 0, followRedirect: true, allowRedirectHosts: true,
  })
  if (res.status < 200 || res.status >= 400) throw new Error('HTTP ' + res.status)
  const text = decodeBody(res.buffer, opts.charset || s.charset || '')
  const ct = String(res.headers?.['content-type'] || '')
  let root = null, kind = 'html'
  if (/json/i.test(ct) || text.trim().startsWith('{') || text.trim().startsWith('[')) {
    try { root = JSON.parse(text); kind = 'json' } catch {}
  }
  if (root === null) { root = parseHtml(text); kind = 'html' }
  const rule = s.ruleSearch || {}
  const baseCtx = makeCtx({ kind, root, html: text, baseUrl: url, key: keyword, page: 1, host, cache: host.cache, crypto: host.crypto, vars: {}, book: { bookUrl: s.url } })
  const items = await evalListRule(rule.bookList, baseCtx)
  const out = []
  for (const item of items.slice(0, 3)) {
    const ic = makeCtx({ kind: kind === 'json' ? 'json' : 'html', root: item, baseUrl: url, key: keyword, page: 1, host, cache: host.cache, crypto: host.crypto, vars: baseCtx.vars, ruleFields: rule })
    const pick = async k => { try { return (await evalRule(rule[k], ic)).trim() } catch { return '' } }
    const name = await pick('name')
    let bookUrl = await pick('bookUrl')
    if (bookUrl && !/^https?:\/\//i.test(bookUrl)) bookUrl = resolveUrl(bookUrl, s.url || url)
    if (!name && !bookUrl) continue
    out.push({ id: `${s.sid}:${bookUrl || name}`, title: name || bookUrl, bookUrl })
  }
  return out
}

console.log('\n=== 结果 ===')
for (const r of rows) {
  console.log(`${r.stage === 'OK' ? '✓' : '·'} ${r.name.padEnd(22)} ${String(r.stage).padEnd(12)} ${r.ms}ms ${r.book || ''} ${r.chapters ? r.chapters + '章' : ''} ${r.err || ''}`)
  if (r.audio) console.log('    audio:', r.audio.slice(0, 110))
}
console.log('\n统计:', JSON.stringify(summary))
