// 极简 HTML DOM 解析器（零依赖）：把 HTML 解析成节点树，供 legado 规则引擎做选择器求值。
// 只做 legado 规则需要的那部分：标签/属性/文本/子节点、class/id/属性/标签名/索引选择。

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'])

function decodeEntities(s) {
  if (!s || s.indexOf('&') < 0) return s || ''
  return String(s)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => { try { return String.fromCodePoint(Number(n)) } catch { return '' } })
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => { try { return String.fromCodePoint(parseInt(n, 16)) } catch { return '' } })
}

export class Node {
  constructor(type, name, attrs, text) {
    this.type = type          // 'tag' | 'text' | 'root'
    this.name = name || ''    // 标签名（小写）或 '#text' / '#root'
    this.attrs = attrs || {}  // 属性名（小写）-> 值
    this.text = text || ''    // 文本节点内容（已解实体）
    this.children = []
    this.parent = null
  }
  get classList() {
    const c = this.attrs.class || this.attrs.className || ''
    return String(c).trim().split(/\s+/).filter(Boolean)
  }
  // 元素自身文本（递归拼接所有文本后代）
  get allText() {
    if (this.type === 'text') return this.text
    let out = ''
    for (const ch of this.children) out += ch.allText
    return out
  }
  // 直接子文本（ownText：仅直接文本子节点）
  get ownText() {
    let out = ''
    for (const ch of this.children) if (ch.type === 'text') out += ch.text
    return out
  }
  // 自身 HTML 序列化（供 @html 规则）
  get outerHtml() {
    if (this.type === 'text') return this.text
    if (this.type === 'root') return this.children.map(c => c.outerHtml).join('')
    const attrs = Object.entries(this.attrs).map(([k, v]) => ` ${k}="${String(v).replace(/"/g, '&quot;')}"`).join('')
    if (VOID_TAGS.has(this.name)) return `<${this.name}${attrs}>`
    return `<${this.name}${attrs}>${this.children.map(c => c.outerHtml).join('')}</${this.name}>`
  }
}

function parseAttrs(raw) {
  const attrs = {}
  if (!raw) return attrs
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g
  let m
  while ((m = re.exec(raw))) {
    const key = m[1].toLowerCase()
    const val = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : ''))
    attrs[key] = decodeEntities(val)
  }
  return attrs
}

// 解析 HTML 成根节点（容错：未闭合标签自动闭合，script/style 内容原样吞掉）
export function parseHtml(html) {
  const root = new Node('root', '#root', {}, '')
  let stack = [root]
  const src = String(html || '')
  let i = 0
  const top = () => stack[stack.length - 1]

  while (i < src.length) {
    const lt = src.indexOf('<', i)
    if (lt < 0) {
      const txt = src.slice(i)
      if (txt) { const n = new Node('text', '#text', {}, decodeEntities(txt)); n.parent = top(); top().children.push(n) }
      break
    }
    if (lt > i) {
      const txt = src.slice(i, lt)
      const n = new Node('text', '#text', {}, decodeEntities(txt)); n.parent = top(); top().children.push(n)
    }
    // 注释
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4)
      i = end < 0 ? src.length : end + 3
      continue
    }
    // doctype / CDATA
    if (src.startsWith('<!', lt) || src.startsWith('<?', lt)) {
      const end = src.indexOf('>', lt)
      i = end < 0 ? src.length : end + 1
      continue
    }
    // 结束标签
    if (src[lt + 1] === '/') {
      const gt = src.indexOf('>', lt)
      if (gt < 0) break
      const name = src.slice(lt + 2, gt).trim().toLowerCase()
      // 向上找同名标签关闭（容错嵌套错乱）
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].name === name) { stack.length = k; break }
      }
      i = gt + 1
      continue
    }
    // 开始标签
    const m = /^<([a-zA-Z][a-zA-Z0-9:-]*)/.exec(src.slice(lt))
    if (!m) {
      // 不是合法标签，当作文本
      const n = new Node('text', '#text', {}, '<'); n.parent = top(); top().children.push(n)
      i = lt + 1
      continue
    }
    const name = m[1].toLowerCase()
    // 找到标签结束的 '>'（注意引号内的 '>'）
    let j = lt + m[0].length
    let quote = ''
    while (j < src.length) {
      const c = src[j]
      if (quote) { if (c === quote) quote = '' }
      else if (c === '"' || c === "'") quote = c
      else if (c === '>') break
      j++
    }
    if (j >= src.length) { i = src.length; break }
    const rawAttrs = src.slice(lt + m[0].length, j)
    const selfClose = /\/\s*$/.test(rawAttrs)
    const attrs = parseAttrs(rawAttrs.replace(/\/\s*$/, ''))
    const el = new Node('tag', name, attrs, '')
    el.parent = top(); top().children.push(el)
    i = j + 1
    if (VOID_TAGS.has(name) || selfClose) continue
    // script/style：原样吞到结束标签
    if (name === 'script' || name === 'style') {
      const close = src.toLowerCase().indexOf('</' + name, i)
      const inner = close < 0 ? src.slice(i) : src.slice(i, close)
      if (inner) { const t = new Node('text', '#text', {}, inner); t.parent = el; el.children.push(t) }
      if (close < 0) { i = src.length; break }
      const gt2 = src.indexOf('>', close)
      i = gt2 < 0 ? src.length : gt2 + 1
      continue
    }
    stack.push(el)
  }
  return root
}

// 广度/深度遍历所有元素节点
export function walkElements(node, fn) {
  if (!node) return
  if (node.type === 'tag') fn(node)
  for (const ch of node.children) walkElements(ch, fn)
}

export { decodeEntities }
