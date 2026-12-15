// 环形日志：捕获 console + 插件日志，统一脱敏，支持订阅(SSE)。零依赖。
const MAX = 1000
const buffer = []
const subscribers = new Set()
let seq = 0 // 单调递增，翻页游标用（毫秒时间戳会同毫秒重叠）

const SENSITIVE = /(cookie|token|password|authorization|secret|api[_-]?key|vkey|pass_hash)\s*[=:]\s*[^\s,;]+/gi
function mask(s) {
  return String(s).replace(SENSITIVE, (m, k) => `${k}=***`)
}

function safeStringify(x) {
  if (typeof x === 'string') return x
  if (x instanceof Error) return x.stack || x.message
  try { return JSON.stringify(x) } catch { return String(x) }
}

function push(level, source, args) {
  const msg = mask(args.map(safeStringify).join(' ')).slice(0, 4000)
  const item = { ts: Date.now(), seq: ++seq, level, source: source || 'system', msg }
  buffer.push(item)
  if (buffer.length > MAX) buffer.shift()
  for (const fn of subscribers) { try { fn(item) } catch {} }
}

export function pushLog(source, level, ...args) { push(level, source, args) }

// 包装 console，把现有 server/registry 的日志收进 ring（保留原始输出）
const orig = {
  log: console.log.bind(console),
  info: console.info.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
}
console.log = (...a) => { push('info', 'system', a); orig.log(...a) }
console.info = (...a) => { push('info', 'system', a); orig.info(...a) }
console.warn = (...a) => { push('warn', 'system', a); orig.warn(...a) }
console.error = (...a) => { push('error', 'system', a); orig.error(...a) }

export function query({ level, source, q, since, before, limit = 200, cursor } = {}) {
  let list = buffer
  if (level) list = list.filter(x => x.level === level)
  if (source) list = list.filter(x => x.source === source)
  if (q) list = list.filter(x => x.msg.includes(q))
  if (since) list = list.filter(x => x.ts >= Number(since))
  // before/cursor 优先用 seq（严格单调）；传 ts 时降级为 ts 比较（兼容旧游标）
  if (before) {
    const b = Number(before)
    list = list.filter(x => (x.seq ? x.seq < b : x.ts < b))
  }
  if (cursor) {
    const c = Number(cursor)
    list = list.filter(x => (x.seq ? x.seq > c : x.ts > c))
  }
  const items = list.slice(-Math.min(limit, MAX))
  const first = items[0]
  const last = items[items.length - 1]
  return {
    items,
    nextCursor: last ? (last.seq ?? last.ts) : (cursor ? Number(cursor) : 0), // 往新翻（cursor 参数用）
    prevCursor: first ? (first.seq ?? first.ts) : 0, // 往早翻（before 参数用）
  }
}

export function clear() { buffer.length = 0 }

export function subscriberCount() { return subscribers.size }

export function subscribe(fn) {
  subscribers.add(fn)
  return () => subscribers.delete(fn)
}

export function makePluginLog(sourceId) {
  return {
    info: (...a) => pushLog(sourceId, 'info', ...a),
    warn: (...a) => pushLog(sourceId, 'warn', ...a),
    error: (...a) => pushLog(sourceId, 'error', ...a),
  }
}
