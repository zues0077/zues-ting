// 用户管理 API（admin only）：/api/users*、/api/auth/*
import * as accounts from './accounts.js'

function json(res, status, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) })
  res.end(body)
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const c of req) {
    size += c.length
    if (size > 64 * 1024) throw new Error('请求体过大')
    chunks.push(c)
  }
  if (!chunks.length) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

const COOKIE = 'zt_token'

function setTokenCookie(res, token, maxAgeSec) {
  res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}`)
}
function clearTokenCookie(res) {
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`)
}

// /api/auth/*：返回 true 已处理
export async function handleAuthApi(method, pathname, q, req, res, parsed) {
  // parsed：server.js 已解析的请求身份 { ok, user, enabled }
  if (pathname === '/api/auth/login') {
    if (method !== 'POST') return json(res, 405, { error: 'method not allowed' }), true
    let body
    try { body = await readBody(req) } catch { return json(res, 400, { error: '请求体无效' }), true }
    const username = String(body.username || '').trim()
    const password = String(body.password ?? '')
    if (!username || !password) return json(res, 400, { error: '请输入账号和密码' }), true
    const u = await accounts.findByUsername(username)
    if (!u || !accounts.verifyPassword(password, u.passHash)) {
      return json(res, 401, { error: '账号或密码错误' }), true
    }
    const token = accounts.signToken(u)
    setTokenCookie(res, token, Math.floor(accounts.TOKEN_TTL_MS / 1000))
    return json(res, 200, { token, user: accounts.publicUser(u) }), true
  }
  if (pathname === '/api/auth/logout') {
    if (method !== 'POST') return json(res, 405, { error: 'method not allowed' }), true
    clearTokenCookie(res)
    return json(res, 200, { ok: true }), true
  }
  if (pathname === '/api/auth/me') {
    if (method !== 'GET') return json(res, 405, { error: 'method not allowed' }), true
    if (!parsed.ok || !parsed.user) return json(res, 401, { error: '未登录' }), true
    return json(res, 200, { user: parsed.user, authDisabled: !parsed.enabled }), true
  }
  return false
}

// /api/users*（admin only）：返回 true 已处理
export async function handleUsersApi(method, pathname, q, req, res, parsed) {
  if (!pathname.startsWith('/api/users')) return false
  if (!parsed.ok || !parsed.user) return json(res, 401, { error: '未登录' }), true
  if (parsed.user.role !== 'admin') return json(res, 403, { error: '需要管理员权限' }), true
  const me = parsed.user

  if (pathname === '/api/users' && method === 'GET') {
    const list = await accounts.all()
    return json(res, 200, { users: list.map(accounts.publicUser), total: list.length }), true
  }

  if (pathname === '/api/users' && method === 'POST') {
    let body
    try { body = await readBody(req) } catch { return json(res, 400, { error: '请求体无效' }), true }
    const r = await accounts.createUser(body)
    if (r.error) return json(res, r.status || 400, { error: r.error }), true
    return json(res, 201, { user: accounts.publicUser(r.user) }), true
  }

  let m = pathname.match(/^\/api\/users\/([^/]+)$/)
  if (m && (method === 'PATCH' || method === 'PUT')) {
    const id = decodeURIComponent(m[1])
    let body
    try { body = await readBody(req) } catch { return json(res, 400, { error: '请求体无效' }), true }
    const patch = {}
    for (const k of ['username', 'password', 'role', 'sources']) {
      if (Object.prototype.hasOwnProperty.call(body, k)) patch[k] = body[k]
    }
    const r = await accounts.updateUser(id, patch)
    if (r.error) return json(res, r.status || 400, { error: r.error }), true
    return json(res, 200, { user: accounts.publicUser(r.user) }), true
  }

  if (m && method === 'DELETE') {
    const id = decodeURIComponent(m[1])
    const r = await accounts.deleteUser(id, me.id)
    if (r.error) return json(res, r.status || 400, { error: r.error }), true
    return json(res, 200, { ok: true }), true
  }

  return json(res, 404, { error: 'api not found' }), true
}
