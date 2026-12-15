// localStorage JSON 持久化，带 schema 版本
// 多账号：key 按当前用户 id 加命名空间前缀（zt_<uid>_<key>），避免切账号串缓存
function currentUid() {
  try {
    const raw = localStorage.getItem('zt_user') || sessionStorage.getItem('zt_user')
    if (raw) { const u = JSON.parse(raw); if (u && u.id) return String(u.id) }
  } catch {}
  return 'default'
}
function nsKey(key) { return `zt_${currentUid()}_${key}` }

export function load(key, fallback) {
  try {
    let raw = localStorage.getItem(nsKey(key))
    // 兼容旧版无前缀 key（仅 default/admin 账号继承旧缓存）
    if (!raw && currentUid() === 'default') raw = localStorage.getItem(key)
    if (!raw) return fallback
    const obj = JSON.parse(raw)
    if (obj && obj.__v === 1 && obj.data !== undefined) return obj.data
    return fallback
  } catch { return fallback }
}

export function save(key, data) {
  try {
    localStorage.setItem(nsKey(key), JSON.stringify({ __v: 1, data }))
  } catch {}
}
