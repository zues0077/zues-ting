// id 全程当不透明字符串处理：懒人 id 是 17~18 位长整数，章节 id 含 '|'
export function splitSourceId(id) {
  if (typeof id !== 'string') return { source: '', opaque: String(id ?? '') }
  const i = id.indexOf(':')
  if (i < 0) return { source: '', opaque: id }
  return { source: id.slice(0, i), opaque: id.slice(i + 1) }
}

export function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00'
  const s = Math.floor(sec)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}
