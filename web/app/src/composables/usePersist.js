// localStorage JSON 持久化，带 schema 版本
export function load(key, fallback) {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return fallback
    const obj = JSON.parse(raw)
    if (obj && obj.__v === 1 && obj.data !== undefined) return obj.data
    return fallback
  } catch { return fallback }
}

export function save(key, data) {
  try {
    localStorage.setItem(key, JSON.stringify({ __v: 1, data }))
  } catch {}
}
