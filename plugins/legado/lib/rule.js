// legado 规则求值核心（零依赖）。
// 支持：JSONPath、CSS/简写选择器、@attr、##正则##、@js:/<js>、&&/||、{{}}模板、@put/@get、java.ajax 预取。
import vm from 'node:vm'
import { parseHtml } from './html.js'
import { query, queryOne } from './jsonpath.js'
import { splitAtRule, selectElements, elementAttr } from './select.js'

export function isHtmlNode(v) {
  return !!(v && typeof v === 'object' && typeof v.type === 'string' && v.attrs && Array.isArray(v.children))
}

export function makeCtx(partial = {}) {
  return {
    kind: 'html',
    root: null,
    html: '',
    baseUrl: '',
    key: '',
    page: 1,
    vars: {},
    book: {},
    chapter: {},
    host: null,
    cache: null,
    ruleFields: null,
    selfFallback: false,
    ...partial,
  }
}

function toStr(v) {
  if (v == null) return ''
  if (typeof v === 'string') return v
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}

// ---------- 顶层入口 ----------

export async function evalRule(rule, ctx) {
  const raw = String(rule == null ? '' : rule)
  if (!raw.trim()) return ''
  return toStr(await evalAny(raw, ctx, 'string'))
}

export async function evalListRule(rule, ctx) {
  const raw = String(rule == null ? '' : rule)
  if (!raw.trim()) return []
  const r = await evalAny(raw, ctx, 'list')
  if (Array.isArray(r)) return r
  if (r === '' || r == null) return []
  return [r]
}

async function evalAny(raw, ctx, mode) {
  const s = String(raw).trim()
  // 整条 <js> 代码块
  const whole = /^<js>([\s\S]*?)<\/js>$/.exec(s)
  if (whole) return runJsSafe(whole[1], ctx)

  let expr = s
  let patterns = []
  if (mode === 'string') {
    const r = splitRegexChain(s)
    expr = r.expr
    patterns = r.patterns
  }

  const ors = splitTopLevel(expr, '||')
  let out = mode === 'list' ? [] : ''
  for (const part of ors) {
    const p = part.trim()
    if (!p) continue
    out = await evalAnd(p, ctx, mode)
    if (mode === 'list') { if (Array.isArray(out) && out.length) break }
    else if (out !== '' && out != null) break
  }
  if (mode === 'string') {
    out = toStr(out)
    if (patterns.length) out = applyPatterns(out, patterns)
  }
  return out
}

async function evalAnd(expr, ctx, mode) {
  const parts = splitTopLevel(expr, '&&')
  if (parts.length <= 1) return evalSingle(expr, ctx, mode)
  if (mode === 'list') {
    const out = []
    for (const p of parts) {
      const v = await evalSingle(p.trim(), ctx, 'list')
      if (Array.isArray(v)) out.push(...v)
    }
    return out
  }
  const vals = []
  for (const p of parts) {
    const v = await evalSingle(p.trim(), ctx, 'string')
    if (v !== '' && v != null) vals.push(toStr(v))
  }
  return vals.join('\n')
}

async function evalSingle(expr, ctx, mode) {
  const s = String(expr || '').trim()
  if (!s) return mode === 'list' ? [] : ''

  // <js> 块出现在规则中间
  if (/<js>/.test(s)) return evalWithJs(s, ctx)

  // @js: 后缀
  const atJs = findAtDirective(s, 'js')
  if (atJs >= 0) {
    const before = s.slice(0, atJs).trim()
    const code = s.slice(atJs + 4)
    let c = ctx
    if (before) {
      const pre = await evalSingle(before, ctx, 'string')
      c = { ...ctx, result: pre }
    }
    return runJsSafe(code, c)
  }

  // @json: 前缀
  if (/^@json:/i.test(s)) {
    const p = s.slice(6).trim()
    const v = query(ctx.root, p.startsWith('$') ? p : '$.' + p)
    return mode === 'list' ? v : toStr(v.length ? v[0] : '')
  }

  // @put / @get 变量
  if (/@put:/.test(s)) return evalPut(s, ctx, mode)
  if (/@get:/.test(s)) return evalGet(s, ctx, mode)

  // {{}} 模板（含单花括号 {$.x} 写法）
  if (/\{\{|\{\$\./.test(s)) {
    return renderTemplate(s, ctx)
  }

  // JSON 上下文 → JSONPath
  if (ctx.kind === 'json') {
    const v = query(ctx.root, s.startsWith('$') ? s : '$.' + s)
    return mode === 'list' ? v : toStr(v.length ? v[0] : '')
  }

  // HTML 上下文
  if (mode === 'list') return selectElements(ctx.root, s)

  const segs = splitAtRule(s)
  let attr = 'text'
  let selRule = ''
  if (segs.length === 1) {
    const seg = segs[0].trim()
    if (isAttrSeg(seg, ctx.root)) { attr = seg; selRule = '' }
    else { attr = 'text'; selRule = seg }
  } else {
    attr = segs[segs.length - 1].trim()
    selRule = segs.slice(0, -1).join('@')
  }
  let roots = selRule ? selectElements(ctx.root, selRule) : [ctx.root]
  // legado 语义：bookList/chapterList 选出的 item 自身就是目标元素时，规则里的 tag.a/class.x
  // 若匹配不到后代，会回退用 item 自身。典型：bookList=tag.a，bookUrl=tag.a@href
  if (!roots.length && ctx.selfFallback && isHtmlNode(ctx.root) && ctx.root.type === 'tag') {
    roots = [ctx.root]
  }
  const vals = roots.map(el => elementAttr(el, attr)).filter(v => v !== '' && v != null)
  return vals.join('\n')
}

function isAttrSeg(seg, root) {
  const s = seg.trim()
  if (/^(text|ownText|html|all|textNodes)$/i.test(s)) return true
  if (root && root.attrs && Object.prototype.hasOwnProperty.call(root.attrs, s.toLowerCase())) return true
  return false
}

async function evalWithJs(s, ctx) {
  const segs = splitJsSegments(s)
  let out = ''
  for (const seg of segs) {
    if (seg.isJs) {
      // legado：<js> 块拿到的是前面段的结果，返回值为新的结果（覆盖而非追加）
      const r = await runJsSafe(seg.code, { ...ctx, result: out || ctx.result })
      out = toStr(r)
    } else {
      // 非 JS 段按普通规则求值（可能含 {{}} 模板或选择器）
      out += toStr(await evalSingle(seg.text, ctx, 'string'))
    }
  }
  return out
}

// ---------- 规则语法拆分 ----------

function splitTopLevel(s, sep) {
  const out = []
  let buf = ''
  let inJs = false, quote = '', depth = 0
  for (let i = 0; i < s.length; i++) {
    if (s.startsWith('<js>', i)) { inJs = true; buf += '<js>'; i += 3; continue }
    if (s.startsWith('</js>', i)) { inJs = false; buf += '</js>'; i += 4; continue }
    if (!inJs) {
      const c = s[i]
      if (quote) { if (c === quote) quote = ''; buf += c; continue }
      if (c === '"' || c === "'" || c === '`') { quote = c; buf += c; continue }
      if (c === '(' || c === '[' || c === '{') depth++
      if (c === ')' || c === ']' || c === '}') depth--
      if (depth === 0 && s.startsWith(sep, i)) { out.push(buf); buf = ''; i += sep.length - 1; continue }
    }
    buf += s[i]
  }
  out.push(buf)
  return out.filter(x => x !== '')
}

function splitRegexChain(rule) {
  const parts = String(rule).split('##')
  if (parts.length < 2) return { expr: rule, patterns: [] }
  const patterns = []
  for (let i = 1; i < parts.length; i += 2) {
    const search = parts[i]
    const replace = parts[i + 1] === undefined ? '' : parts[i + 1]
    if (search) patterns.push({ search, replace })
  }
  return { expr: parts[0], patterns }
}

function applyPatterns(text, patterns) {
  let out = String(text == null ? '' : text)
  for (const p of patterns) {
    if (!p.search) continue
    let re
    try { re = new RegExp(p.search, 'g') } catch { continue }
    const rep = String(p.replace || '').replace(/\\n/g, '\n').replace(/\\t/g, '\t')
    out = out.replace(re, rep)
  }
  return out
}

// ---------- 模板 ----------

export function renderTemplate(tpl, ctx) {
  return String(tpl || '').replace(/\{\{([\s\S]*?)\}\}|\{(\$[^{}]*)\}/g, (all, a, b) => {
    const expr = (a !== undefined ? a : b || '').trim()
    if (!expr) return ''
    try { return toStr(evalTemplateExpr(expr, ctx)) } catch { return '' }
  })
}

function evalTemplateExpr(expr, ctx) {
  const java = makeJava(ctx, [])
  const sandbox = {
    key: ctx.key || '', page: ctx.page == null ? 1 : ctx.page, baseUrl: ctx.baseUrl || '',
    book: ctx.book || {}, chapter: ctx.chapter || {},
    java, cache: ctx.cache || { get: () => '', set: () => {} },
    vars: ctx.vars || {},
  }
  let code = String(expr).replace(/(?<!['"])\$\.\.?[A-Za-z0-9_$.\[\]]*/g, (p) => `__jp(${JSON.stringify(p)})`)
  const fn = new vm.Script(`(function(){ return (${code}) })()`)
  const out = fn.runInNewContext({
    ...sandbox,
    __jp: (p) => {
      const v = queryOne(ctx.root, p)
      if (v !== '' && /^-?\d+(\.\d+)?$/.test(v)) return Number(v)
      return v
    },
  }, { timeout: 3000 })
  return out === undefined || out === null ? '' : out
}

// ---------- JS 规则执行（含 java.ajax 预取）----------

async function runJsSafe(code, ctx) {
  const cache = ctx.__ajaxCache || new Map()
  const c = { ...ctx, __ajaxCache: cache }
  for (let round = 0; round < 6; round++) {
    const pending = []
    let out
    try { out = runJsSync(code, c, pending) } catch (e) { throw e }
    if (!pending.length) return out
    let fetched = 0
    for (const u of pending) {
      if (cache.has(u)) continue
      try { cache.set(u, await fetchAjax(u, c)); fetched++ }
      catch { cache.set(u, '') }
    }
    if (!fetched) return out
  }
  return ''
}

function runJsSync(code, ctx, pending) {
  const java = makeJava(ctx, pending)
  const sandbox = {
    result: ctx.result,
    baseUrl: ctx.baseUrl || '',
    src: ctx.baseUrl || '',
    book: ctx.book || {},
    chapter: ctx.chapter || {},
    key: ctx.key || '',
    page: ctx.page == null ? 1 : ctx.page,
    java,
    cookie: { getCookie: () => '', setCookie: () => {} },
    cache: ctx.cache || { get: () => '', set: () => {}, delete: () => {} },
    source: ctx.source || {},
    String, Number, Boolean, Array, Object, JSON, Math, Date, RegExp, Error,
    parseInt, parseFloat, isNaN, encodeURIComponent, decodeURIComponent,
    console: { log: () => {} },
  }
  sandbox.globalThis = sandbox
  // legado 的 js 规则大多是表达式（如 `"http://x/" + baseUrl`），少数是多语句脚本
  let script
  try { script = new vm.Script(`(function(){ return (${code}\n) })()`) }
  catch { script = new vm.Script(`(function(){ ${code} })()`) }
  return script.runInNewContext(sandbox, { timeout: 5000 })
}

function makeJava(ctx, pending) {
  const vars = ctx.vars || {}
  const cache = ctx.__ajaxCache || new Map()
  const doAjax = (url, opts) => {
    const key = normalizeAjaxKey(url, opts)
    if (cache.has(key)) return cache.get(key)
    pending.push(key)
    return ''
  }
  return {
    ajax: doAjax,
    get: doAjax,
    connect: doAjax,
    post: (url, body) => doAjax(url, { method: 'POST', body }),
    getString: (path) => String(queryOne(ctx.root, path)),
    put: (k, v) => { vars[k] = v; return v },
    get: (k) => vars[k],
    base64Encode: (s) => Buffer.from(String(s)).toString('base64'),
    base64Decode: (s) => Buffer.from(String(s), 'base64').toString('utf8'),
    md5Encode: (s) => ctx.crypto ? ctx.crypto.md5(String(s)) : '',
    md5: (s) => ctx.crypto ? ctx.crypto.md5(String(s)) : '',
    timeFormat: (ts) => formatTime(ts),
    log: () => {},
    htmlFormat: () => '',
    getFromCache: (k) => ctx.cache ? (ctx.cache.get('lg:' + k) || '') : '',
    setFromCache: (k, v) => { if (ctx.cache) ctx.cache.set('lg:' + k, v, 600000) },
  }
}

function normalizeAjaxKey(url, opts) {
  let u = String(url || '')
  let o = opts
  // legado 里 java.ajax 的参数可以是 "url,{options}" 字符串
  if (!o) {
    const m = /^(.*?),\s*(\{[\s\S]*\})$/.exec(u)
    if (m && /^https?:\/\//i.test(m[1].trim())) { u = m[1].trim(); o = m[2] }
  }
  return JSON.stringify([u, o || null])
}

function parseAjaxKey(key) {
  try {
    const [u, o] = JSON.parse(key)
    return { url: u, opts: o }
  } catch { return { url: key, opts: null } }
}

async function fetchAjax(key, ctx) {
  const { url, opts } = parseAjaxKey(key)
  if (typeof ctx.ajaxSync === 'function') {
    const v = ctx.ajaxSync(url, opts)
    if (v !== undefined) return v
  }
  if (ctx.host) {
    const o = parseAjaxOpts(opts)
    const res = await ctx.host.request(url, { ...o, retries: 1, timeoutMs: 15000 })
    return decodeBody(res.buffer, o.charset)
  }
  throw new Error('legado: 无可用请求通道 ' + url)
}

function parseAjaxOpts(opts) {
  if (!opts) return {}
  if (typeof opts === 'string') {
    try { opts = JSON.parse(opts.replace(/'/g, '"')) } catch { return {} }
  }
  const out = {}
  if (opts.method) out.method = String(opts.method).toUpperCase()
  if (opts.body != null) out.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body)
  if (opts.headers) out.headers = opts.headers
  if (opts.charset) out.charset = String(opts.charset)
  return out
}

export function decodeBody(buf, charset) {
  const cs = String(charset || '').toLowerCase()
  if (!cs || cs === 'utf-8' || cs === 'utf8') return Buffer.from(buf).toString('utf8')
  try { return new TextDecoder(cs === 'gb2312' ? 'gbk' : cs).decode(buf) } catch { return Buffer.from(buf).toString('utf8') }
}

function formatTime(ts) {
  let ms = Number(ts)
  if (!Number.isFinite(ms) || ms <= 0) return ''
  if (ms < 1e12) ms = ms * 1000
  const d = new Date(ms)
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

async function evalPut(s, ctx, mode) {
  const m = /^(.*?)@put:(\{[^}]*\})$/s.exec(s)
  if (!m) return mode === 'list' ? [] : ''
  const base = await evalSingle(m[1], ctx, mode)
  const inner = m[2].slice(1, -1)
  for (const pair of inner.split(',')) {
    const idx = pair.indexOf(':')
    if (idx < 0) continue
    const k = pair.slice(0, idx).trim()
    const v = pair.slice(idx + 1).trim()
    if (!k || !v) continue
    ctx.vars[k] = fieldValue(ctx, v)
  }
  return base
}

// @put 的值是「当前条目的字段名」：json 取属性；html 取属性或 text；
// 若调用方传了 ruleFields（ruleSearch 对象），字段名优先按同名规则求值（legado 原生语义）
function fieldValue(ctx, v) {
  const rules = ctx.ruleFields || {}
  if (rules[v]) {
    try {
      if (ctx.kind === 'json') {
        const r = query(ctx.root, String(rules[v]).startsWith('$') ? rules[v] : '$.' + rules[v])
        return r.length ? toStr(r[0]) : ''
      }
      const segs = splitAtRule(String(rules[v]))
      if (segs.length > 1) {
        const attr = segs[segs.length - 1].trim()
        const els = selectElements(ctx.root, segs.slice(0, -1).join('@'))
        return els.length ? elementAttr(els[0], attr) : ''
      }
    } catch {}
  }
  const isRule = v.startsWith('$') || v.includes('@') || v.includes('##')
  if (isRule) {
    try {
      if (ctx.kind === 'json') {
        const r = query(ctx.root, v.startsWith('$') ? v : '$.' + v)
        return r.length ? toStr(r[0]) : ''
      }
      const segs = splitAtRule(v)
      if (segs.length > 1) {
        const attr = segs[segs.length - 1].trim()
        const els = selectElements(ctx.root, segs.slice(0, -1).join('@'))
        return els.length ? elementAttr(els[0], attr) : ''
      }
    } catch {}
  }
  if (ctx.kind === 'json') {
    const val = ctx.root?.[v]
    return val == null ? '' : (typeof val === 'object' ? JSON.stringify(val) : String(val))
  }
  return elementAttr(ctx.root, v)
}

async function evalGet(s, ctx, mode) {
  let hit = false
  let solo = null
  const replaced = s.replace(/@get:\{([^}]+)\}/g, (_, k) => {
    hit = true
    const key = String(k).replace(/[{}]/g, '').trim()
    const v = ctx.vars[key]
    solo = v == null ? '' : String(v)
    return solo
  })
  if (!hit) return mode === 'list' ? [] : ''
  // 整条规则只有 @get:{x} 时直接返回变量值
  if (replaced.trim() === (solo || '').trim() || replaced.trim() === '') return solo || ''
  return evalSingle(replaced, ctx, mode)
}

function findAtDirective(s, name) {
  let inJs = false, quote = ''
  for (let i = 0; i < s.length; i++) {
    if (s.startsWith('<js>', i)) { inJs = true; i += 3; continue }
    if (s.startsWith('</js>', i)) { inJs = false; i += 4; continue }
    if (inJs) continue
    const c = s[i]
    if (quote) { if (c === quote) quote = ''; continue }
    if (c === '"' || c === "'") { quote = c; continue }
    if (c === '@' && s.slice(i + 1, i + 2 + name.length).toLowerCase() === name + ':') return i
  }
  return -1
}

function splitJsSegments(s) {
  const segs = []
  const re = /<js>([\s\S]*?)<\/js>/g
  let last = 0, m
  while ((m = re.exec(s))) {
    if (m.index > last) segs.push({ isJs: false, text: s.slice(last, m.index) })
    segs.push({ isJs: true, code: m[1] })
    last = m.index + m[0].length
  }
  if (last < s.length) segs.push({ isJs: false, text: s.slice(last) })
  return segs
}

export { parseHtml, splitTopLevel, splitRegexChain, applyPatterns, query, queryOne }
