// legado 选择器求值（零依赖）。
// 支持 legado 简写：tag.x / class.x / id.x / text.x / children / outerHtml / outerBody
// 以及常见 CSS：tag、.class、#id、[attr="v"]、后代空格、子代 >、逗号并列、索引 .N / !N（排除）

import { parseHtml, walkElements } from './html.js'

// 解析 CSS 选择器（简单版）：返回匹配的元素数组（在给定根下，按文档顺序）
function matchSimple(el, sel) {
  // sel 形如 tag#id.class[attr="v"]
  const re = /([a-zA-Z][a-zA-Z0-9:-]*|\*)|#([A-Za-z0-9_-]+)|\.([A-Za-z0-9_-]+)|\[([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:([~^$*|]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g
  let m
  let matched = false
  while ((m = re.exec(sel))) {
    matched = true
    if (m[1]) {
      if (m[1] !== '*' && el.name !== m[1].toLowerCase()) return false
    } else if (m[2]) {
      if ((el.attrs.id || '') !== m[2]) return false
    } else if (m[3]) {
      if (!el.classList.includes(m[3])) return false
    } else if (m[4]) {
      const attr = m[4].toLowerCase()
      const op = m[5]
      const want = m[6] !== undefined ? m[6] : (m[7] !== undefined ? m[7] : (m[8] !== undefined ? m[8].trim() : ''))
      const have = el.attrs[attr]
      if (have === undefined) return false
      if (op === '=' && have !== want) return false
      if (op === '*=' && !String(have).includes(want)) return false
      if (op === '^=' && !String(have).startsWith(want)) return false
      if (op === '$=' && !String(have).endsWith(want)) return false
      if (op === '~=' && !String(have).split(/\s+/).includes(want)) return false
    }
  }
  return matched
}

// 把一个 CSS 选择器（可能含空格后代 / > 子代 / 逗号并列）在 roots 下求值
function cssSelect(roots, selector) {
  const out = []
  const groups = selector.split(',').map(s => s.trim()).filter(Boolean)
  for (const g of groups) {
    // 拆成 token：元素 或 '>'
    const tokens = []
    let buf = ''
    for (let i = 0; i < g.length; i++) {
      const c = g[i]
      if (c === '>') { if (buf.trim()) tokens.push({ type: 'desc', sel: buf.trim() }); buf = ''; tokens.push({ type: 'child' }); continue }
      if (/\s/.test(c)) { if (buf.trim()) tokens.push({ type: 'desc', sel: buf.trim() }); buf = ''; continue }
      buf += c
    }
    if (buf.trim()) tokens.push({ type: 'desc', sel: buf.trim() })
    if (!tokens.length) continue

    let current = roots.slice()
    let direct = false
    for (const t of tokens) {
      if (t.type === 'child') { direct = true; continue }
      const next = []
      for (const root of current) {
        if (direct) {
          for (const ch of root.children) {
            if (ch.type === 'tag' && matchSimple(ch, t.sel)) next.push(ch)
          }
        } else {
          walkElements(root, el => { if (el !== root && matchSimple(el, t.sel)) next.push(el) })
        }
      }
      // 去重保持顺序
      current = [...new Set(next)]
      direct = false
    }
    out.push(...current)
  }
  return [...new Set(out)]
}

// 元素集合 → 按索引取（支持 .N / .-1 / !N）
function pickIndex(list, idx, exclude) {
  if (exclude) {
    const i = idx < 0 ? list.length + idx : idx
    return list.filter((_, k) => k !== i)
  }
  const i = idx < 0 ? list.length + idx : idx
  if (i < 0 || i >= list.length) return []
  return [list[i]]
}

// 取单个元素集：按 legado 简写解析一个段（不含 @attr）
function selectSegment(roots, seg) {
  let s = String(seg || '').trim()
  if (!s) return roots.slice()

  // 末尾索引：.0 / .-1 或 !0 / !-1
  let index = null, exclude = false
  let m = /^(.*?)(!)(-?\d+)$/.exec(s)
  if (m && m[1]) { exclude = true; index = Number(m[3]); s = m[1] }
  else {
    m = /^(.*?)\.(-?\d+)$/.exec(s)
    if (m && m[1]) { index = Number(m[2]); s = m[1] }
  }

  let result
  if (/^tag\./i.test(s)) {
    const tag = s.slice(4).trim().toLowerCase()
    result = []
    for (const r of roots) walkElements(r, el => { if (el !== r && el.name === tag) result.push(el) })
  } else if (/^class\./i.test(s)) {
    const classes = s.slice(6).trim().split(/\s+/).filter(Boolean)
    result = []
    for (const r of roots) walkElements(r, el => {
      if (el === r) return
      if (classes.every(c => el.classList.includes(c))) result.push(el)
    })
  } else if (/^id\./i.test(s)) {
    const id = s.slice(3).trim()
    result = []
    for (const r of roots) walkElements(r, el => { if (el !== r && (el.attrs.id || '') === id) result.push(el) })
  } else if (/^text\./i.test(s)) {
    const txt = s.slice(5).trim()
    result = []
    for (const r of roots) walkElements(r, el => { if (el !== r && el.ownText.trim() === txt) result.push(el) })
  } else if (/^children$/i.test(s)) {
    result = []
    for (const r of roots) for (const ch of r.children) if (ch.type === 'tag') result.push(ch)
  } else if (/^outerHtml$/i.test(s)) {
    result = roots
  } else if (/^outerBody$/i.test(s)) {
    result = roots
  } else if (/^\./.test(s)) {
    // .book-meta → class
    result = selectSegment(roots, 'class.' + s.slice(1))
  } else if (/^#/.test(s) && !/\s/.test(s)) {
    result = []
    const id = s.slice(1)
    for (const r of roots) walkElements(r, el => { if (el !== r && (el.attrs.id || '') === id) result.push(el) })
  } else if (/^a\.[A-Za-z0-9_-]+$/.test(s) || /^[a-zA-Z][a-zA-Z0-9]*\.[A-Za-z0-9_-]+$/.test(s)) {
    // a.book-card → tag + class
    const i = s.indexOf('.')
    result = selectSegment(roots, `tag.${s.slice(0, i)}`)
    const cls = s.slice(i + 1).split('.')
    result = result.filter(el => cls.every(c => el.classList.includes(c)))
  } else if (/[\s>\[#,]/.test(s) || /^[a-zA-Z][a-zA-Z0-9-]*$/.test(s)) {
    result = cssSelect(roots, s)
  } else {
    // 未知形态：按 class 兜底
    result = selectSegment(roots, 'class.' + s)
  }

  if (index !== null) result = pickIndex(result, index, exclude)
  return result
}

// 按 @ 拆段（跳过 <js> 块里的 @）
export function splitAtRule(rule) {
  const parts = []
  let buf = ''
  let inJs = false
  const s = String(rule || '')
  for (let i = 0; i < s.length; i++) {
    if (s.startsWith('<js>', i)) { inJs = true; buf += '<js>'; i += 3; continue }
    if (s.startsWith('</js>', i)) { inJs = false; buf += '</js>'; i += 4; continue }
    if (!inJs && s[i] === '@') {
      // @js: / @json: / @put: / @get: 等是后缀指令，也要切出来
      parts.push(buf); buf = ''
      continue
    }
    buf += s[i]
  }
  parts.push(buf)
  return parts.filter(p => p !== '')
}

// 在根节点下按 legado 规则（不含 @attr 后缀）选出元素集合
export function selectElements(root, rule) {
  const segs = splitAtRule(rule)
  let current = [root]
  for (const seg of segs) {
    if (/^(js|json|put|get|css|xpath):/i.test(seg)) continue // 指令段由 rule.js 处理
    current = selectSegment(current, seg)
    if (!current.length) return []
  }
  return current
}

// 取元素的某个属性/文本
export function elementAttr(el, attr) {
  const a = String(attr || '').trim()
  if (!a) return ''
  if (a === 'text') return el.allText
  if (a === 'ownText') return el.ownText
  if (a === 'textNodes') return el.allText
  if (a === 'html') return el.outerHtml
  if (a === 'all') return el.allText
  const v = el.attrs[a.toLowerCase()]
  return v === undefined ? '' : String(v)
}

export { parseHtml }
