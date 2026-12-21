// legado 请求构建：把 searchUrl / ruleSearch.bookUrl / ruleToc.chapterUrl 解析成可发请求的规格。
// 支持 legado 的 "url,{json选项}" 语法（method/body/headers/charset）、{{key}}/{{page}}/{{$.id}} 模板、
// 相对地址补全（以 bookSourceUrl 为基准）。

// 解析 "url,{...}" → { url, opts }
export function parseUrlSpec(raw, { baseUrl = '' } = {}) {
  const s = String(raw || '').trim()
  if (!s) return { url: '', opts: {} }
  // 找第一个顶层逗号 + 花括号选项
  let urlPart = s
  let optPart = ''
  const idx = s.indexOf(',')
  if (idx > 0) {
    const rest = s.slice(idx + 1).trim()
    if (rest.startsWith('{')) { urlPart = s.slice(0, idx).trim(); optPart = rest }
  }
  let opts = {}
  if (optPart) opts = parseJsObject(optPart)
  const url = resolveUrl(urlPart, baseUrl)
  return { url, opts }
}

// 解析 legado 的宽松对象字面量（单引号、无引号 key、多行）
export function parseJsObject(text) {
  const src = String(text || '').trim()
  if (!src) return {}
  // 先尝试标准 JSON
  try { return JSON.parse(src) } catch {}
  // 宽松：单引号 → 双引号；无引号 key 加引号；去掉尾逗号
  let s = src
    .replace(/\/\/[^\n]*/g, '')
    .replace(/'([^'\\]*(?:\\.[^'\\]*)*)'/g, (_, inner) => JSON.stringify(inner))
    .replace(/([{,]\s*)([A-Za-z_$][A-Za-z0-9_$]*)\s*:/g, '$1"$2":')
    .replace(/,\s*([}\]])/g, '$1')
  try { return JSON.parse(s) } catch {}
  // 仍失败：用沙箱求值
  try {
    const fn = new Function(`"use strict"; return (${src})`)
    const v = fn()
    return v && typeof v === 'object' ? v : {}
  } catch { return {} }
}

export function resolveUrl(u, base) {
  const s = String(u || '').trim()
  if (!s) return ''
  if (/^https?:\/\//i.test(s)) return s
  if (!base) return s
  try { return new URL(s, base).toString() } catch { return s }
}

// 把 {{...}} 模板用上下文渲染（key/page/baseUrl/json/book/chapter）
export function renderUrlTemplate(tpl, ctx) {
  return String(tpl || '').replace(/\{\{([\s\S]*?)\}\}/g, (_, expr) => {
    const e = expr.trim()
    try {
      if (e === 'key') return encodeURIComponent(String(ctx.key || ''))
      if (e === 'page') return String(ctx.page == null ? 1 : ctx.page)
      if (/^page\s*-\s*\d+$/.test(e)) return String(Math.max(0, Number(ctx.page || 1) - Number(e.split('-')[1].trim())))
      if (e === 'baseUrl') return String(ctx.baseUrl || '')
      if (e.startsWith('$')) return String(queryValue(ctx.json, e))
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(e) && e in (ctx.vars || {})) return String(ctx.vars[e])
      if (e.startsWith('book.')) return String(getPath(ctx.book, e.slice(5)))
      if (e.startsWith('chapter.')) return String(getPath(ctx.chapter, e.slice(7)))
      return String(evalSimple(e, ctx))
    } catch { return '' }
  })
}

function evalSimple(expr, ctx) {
  const sandbox = { key: ctx.key || '', page: ctx.page || 1, baseUrl: ctx.baseUrl || '', book: ctx.book || {}, chapter: ctx.chapter || {} }
  const fn = new Function('__s', `with(__s){ return (${expr}) }`)
  const v = fn(sandbox)
  return v == null ? '' : v
}

function getPath(obj, p) {
  let cur = obj
  for (const k of String(p).split('.')) {
    if (cur == null) return ''
    cur = cur[k]
  }
  return cur == null ? '' : cur
}

function queryValue(json, path) {
  let cur = json
  const tokens = String(path).replace(/^\$\.?/, '').split(/[.\[\]]/).filter(Boolean)
  for (const t of tokens) {
    if (cur == null) return ''
    if (t === '*') continue
    cur = cur[t]
  }
  return cur == null ? '' : (typeof cur === 'object' ? JSON.stringify(cur) : cur)
}

// 构造搜索请求：searchUrl 含 {{key}}/{{page}}，可能带 POST 选项
export function buildSearchRequest(source, keyword, page) {
  const base = source.bookSourceUrl || ''
  const raw = String(source.searchUrl || '')
  // searchUrl 可能是 <js>...</js>（少数源）——此处不处理，交给插件层
  const rendered = renderUrlTemplate(raw, { key: keyword, page: page || 1, baseUrl: base, json: {} })
  const { url, opts } = parseUrlSpec(rendered, { baseUrl: base })
  return { url, opts, headers: parseHeaders(source.header) }
}

// 解析源里的 header 字段：可能是 JSON 对象，也可能是纯 UA 字符串
export function parseHeaders(h) {
  const s = String(h || '').trim()
  if (!s) return {}
  if (s.startsWith('{')) {
    const o = parseJsObject(s)
    const out = {}
    for (const [k, v] of Object.entries(o)) if (typeof v === 'string' || typeof v === 'number') out[k] = String(v)
    return out
  }
  return { 'User-Agent': s }
}
