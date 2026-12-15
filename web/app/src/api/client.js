// 唯一发请求处：同源相对路径 + Basic 头注入 + 401 事件 + 错误归一化
import { useAuthStore } from '../stores/auth.js'

let unauthorizedHandler = null
export function onUnauthorized(fn) { unauthorizedHandler = fn }

function authHeader() {
  try {
    const auth = useAuthStore()
    return auth.authorization
  } catch {
    // store 尚未初始化（启动探测阶段），直接从存储读
    const token = localStorage.getItem('zt_token') || sessionStorage.getItem('zt_token')
    if (token) return 'Bearer ' + token
    const legacy = sessionStorage.getItem('zt_auth_token')
    return legacy ? 'Basic ' + legacy : ''
  }
}

export async function request(path, opts = {}) {
  const headers = { ...(opts.headers || {}) }
  const a = authHeader()
  if (a) headers.Authorization = a
  if (opts.body && typeof opts.body !== 'string') {
    headers['Content-Type'] = 'application/json'
    opts.body = JSON.stringify(opts.body)
  }
  let res
  try {
    res = await fetch(path, { ...opts, headers })
  } catch (e) {
    throw new Error('网络错误: ' + e.message)
  }
  if (res.status === 401) {
    if (unauthorizedHandler) unauthorizedHandler()
    throw new Error('认证失败，请重新登录')
  }
  const text = await res.text()
  let data
  try { data = text ? JSON.parse(text) : {} } catch { data = { raw: text } }
  if (!res.ok) {
    throw new Error(data.error || data.message || `请求失败(${res.status})`)
  }
  return data
}

export const get = (p) => request(p)
export const post = (p, body) => request(p, { method: 'POST', body })
export const put = (p, body) => request(p, { method: 'PUT', body })
export const patch = (p, body) => request(p, { method: 'PATCH', body })
export const del = (p) => request(p, { method: 'DELETE' })

// 网关三接口
export const gateway = {
  sources: () => get('/sources'),
  search: (source, q, page = 1) => get(`/search?source=${encodeURIComponent(source)}&q=${encodeURIComponent(q)}&page=${page}`),
  chapters: (bookId) => get('/chapters?book_id=' + encodeURIComponent(bookId)),
  audio: (chapterId) => get('/audio?chapter_id=' + encodeURIComponent(chapterId)),
}

// 业务接口
export const api = {
  bookshelf: () => get('/api/bookshelf'),
  addBook: (book) => post('/api/bookshelf', book),
  removeBook: (id) => del('/api/bookshelf?id=' + encodeURIComponent(id)),
  patchBook: (id, patchObj) => patch('/api/bookshelf/' + encodeURIComponent(id), patchObj),
  progressContinue: () => get('/api/progress/continue'),
  progressOne: (bookId) => get('/api/progress/' + encodeURIComponent(bookId)),
  reportProgress: (data) => put('/api/progress', data),
  settings: () => get('/api/settings'),
  saveSettings: (values) => put('/api/settings', { values }),
  history: (params = {}) => {
    const qs = new URLSearchParams()
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') qs.set(k, v)
    const s = qs.toString()
    return get('/api/history' + (s ? '?' + s : ''))
  },
}

// 插件管理接口
export const adminApi = {
  plugins: () => get('/api/plugins'),
  setPluginState: (id, enabled) => put(`/api/plugins/${encodeURIComponent(id)}/state`, { enabled }),
  reloadPlugin: (id) => post(`/api/plugins/${encodeURIComponent(id)}/reload`),
  getConfig: (id) => get(`/api/plugins/${encodeURIComponent(id)}/config`),
  saveConfig: (id, values) => put(`/api/plugins/${encodeURIComponent(id)}/config`, { values }),
  probeStatus: (detail) => get('/api/plugins/probe/status' + (detail ? '?detail=1' : '')),
  probePlugin: (id) => post(`/api/plugins/${encodeURIComponent(id)}/probe`),
  probeAll: () => post('/api/plugins/probe/run'),
  logs: (params) => get('/api/logs?' + new URLSearchParams(params || {})),
  clearLogs: () => request('/api/logs', { method: 'DELETE' }),
  // SSE 实时日志流：返回 { close() }；onItem 每条新日志回调一次
  logsStream(onItem, onError) {
    const es = new EventSource('/api/logs/stream')
    es.onmessage = (ev) => {
      try { onItem(JSON.parse(ev.data)) } catch {}
    }
    if (onError) es.onerror = () => onError()
    return { close: () => es.close() }
  },
  checkUpdates: () => get('/api/plugins/updates/check'),
  applyUpdates: (ids) => post('/api/plugins/updates/apply', { ids }),
}

// 用户管理接口（admin）
export const usersApi = {
  list: () => get('/api/users'),
  create: (data) => post('/api/users', data),
  update: (id, patch) => patch('/api/users/' + encodeURIComponent(id), patch),
  remove: (id) => del('/api/users/' + encodeURIComponent(id)),
}
