// 极简 JSONPath 求值（零依赖）：覆盖 legado 规则里常见的写法。
// 支持：$ 根、.key、['key']、[0]、[-1]、[*]、.*、..key（递归下降）、[?(@.key)]（存在性过滤）、[?(@.key == 'v')]
// 返回：匹配到的值数组（数组为空 = 无匹配）。

function toArray(v) { return Array.isArray(v) ? v : [v] }

// 递归收集所有后代中 key 对应的值（..key）
function deepCollect(node, key, out) {
  if (node === null || node === undefined) return
  if (Array.isArray(node)) { for (const it of node) deepCollect(it, key, out); return }
  if (typeof node !== 'object') return
  for (const [k, v] of Object.entries(node)) {
    if (key === '*' || k === key) out.push(v)
    deepCollect(v, key, out)
  }
}

// 把路径拆成 token 序列
// token: {type:'key', name} | {type:'index', i} | {type:'wild'} | {type:'deep', name} | {type:'filter', expr}
function tokenize(path) {
  const tokens = []
  let i = 0
  const s = String(path || '')
  while (i < s.length) {
    const c = s[i]
    if (c === '$') { i++; continue }
    if (c === '.') {
      if (s[i + 1] === '.') {
        i += 2
        let j = i
        while (j < s.length && /[A-Za-z0-9_$*\-]/.test(s[j])) j++
        tokens.push({ type: 'deep', name: s.slice(i, j) || '*' })
        i = j
        continue
      }
      i++
      if (s[i] === '*') { tokens.push({ type: 'wild' }); i++; continue }
      if (s[i] === '[') continue // 交给下面处理
      let j = i
      while (j < s.length && /[A-Za-z0-9_$\-]/.test(s[j])) j++
      if (j === i) { i++; continue }
      tokens.push({ type: 'key', name: s.slice(i, j) })
      i = j
      continue
    }
    if (c === '[') {
      const end = findCloseBracket(s, i)
      const inner = s.slice(i + 1, end).trim()
      i = end + 1
      if (inner === '*') { tokens.push({ type: 'wild' }); continue }
      if (inner.startsWith('?(') && inner.endsWith(')')) {
        tokens.push({ type: 'filter', expr: inner.slice(2, -1).trim() })
        continue
      }
      if (/^-?\d+$/.test(inner)) { tokens.push({ type: 'index', i: Number(inner) }); continue }
      if (/^['"](.*)['"]$/.test(inner)) { tokens.push({ type: 'key', name: inner.slice(1, -1) }); continue }
      // 其他不认识的：跳过
      continue
    }
    // 裸 key（无前导点）
    let j = i
    while (j < s.length && /[A-Za-z0-9_$]/.test(s[j])) j++
    if (j > i) { tokens.push({ type: 'key', name: s.slice(i, j) }); i = j; continue }
    i++
  }
  return tokens
}

function findCloseBracket(s, start) {
  let depth = 0, quote = ''
  for (let i = start; i < s.length; i++) {
    const c = s[i]
    if (quote) { if (c === quote) quote = ''; continue }
    if (c === '"' || c === "'") { quote = c; continue }
    if (c === '[') depth++
    else if (c === ']') { depth--; if (depth === 0) return i }
  }
  return s.length - 1
}

// 过滤表达式求值：支持 @.key（存在/truthy）、@.key == 'v'、@.key != null
function evalFilter(item, expr) {
  if (item === null || item === undefined) return false
  const eq = /^@\.([A-Za-z0-9_$]+)\s*(==|!=)\s*(.+)$/.exec(expr)
  if (eq) {
    const [, key, op, rhsRaw] = eq
    const rhs = rhsRaw.trim()
    const v = item[key]
    let target
    if (rhs === 'null') target = null
    else if (rhs === 'true') target = true
    else if (rhs === 'false') target = false
    else if (/^['"].*['"]$/.test(rhs)) target = rhs.slice(1, -1)
    else if (/^-?\d+(\.\d+)?$/.test(rhs)) target = Number(rhs)
    else target = rhs
    return op === '==' ? v === target : v !== target
  }
  const exist = /^@\.([A-Za-z0-9_$]+)$/.exec(expr)
  if (exist) {
    const v = item[exist[1]]
    return v !== undefined && v !== null && v !== ''
  }
  return false
}

// 求值：返回匹配数组
export function query(root, path) {
  const tokens = tokenize(path)
  let cur = [root]
  for (const t of tokens) {
    const next = []
    for (const node of cur) {
      if (node === null || node === undefined) continue
      if (t.type === 'key') {
        if (typeof node === 'object' && !Array.isArray(node) && Object.prototype.hasOwnProperty.call(node, t.name)) {
          next.push(node[t.name])
        } else if (Array.isArray(node)) {
          // 对数组上的 key：legado 的 "$.a.*" 语义可能作用于元素；这里按元素逐个取
          for (const it of node) if (it && typeof it === 'object' && t.name in it) next.push(it[t.name])
        }
      } else if (t.type === 'index') {
        if (Array.isArray(node)) {
          const idx = t.i < 0 ? node.length + t.i : t.i
          if (idx >= 0 && idx < node.length) next.push(node[idx])
        } else if (node && typeof node === 'object') {
          const keys = Object.keys(node)
          const idx = t.i < 0 ? keys.length + t.i : t.i
          if (idx >= 0 && idx < keys.length) next.push(node[keys[idx]])
        }
      } else if (t.type === 'wild') {
        if (Array.isArray(node)) next.push(...node)
        else if (node && typeof node === 'object') next.push(...Object.values(node))
      } else if (t.type === 'deep') {
        deepCollect(node, t.name, next)
      } else if (t.type === 'filter') {
        if (Array.isArray(node)) {
          for (const it of node) if (evalFilter(it, t.expr)) next.push(it)
        } else if (node && typeof node === 'object') {
          if (evalFilter(node, t.expr)) next.push(node)
        }
      }
    }
    cur = next
  }
  return cur
}

// legado 里 JSONPath 结果取第一项（大多规则是单值）；多值场景调用方自己处理
export function queryOne(root, path) {
  const r = query(root, path)
  if (!r.length) return ''
  const v = r[0]
  if (v === null || v === undefined) return ''
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}
