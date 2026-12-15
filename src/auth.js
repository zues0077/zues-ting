// 鉴权：HTTP Basic（兼容老客户端/curl）+ Bearer/Cookie 会话 token（前端登录用）
// 账号来自 data/users.json（见 accounts.js）；密码只存 scrypt 哈希
import * as accounts from './accounts.js'

function parseBasic(header) {
  if (!header || !header.startsWith('Basic ')) return null
  try {
    const raw = Buffer.from(header.slice(6), 'base64').toString('utf8')
    const i = raw.indexOf(':')
    if (i < 0) return null
    return { user: raw.slice(0, i), pass: raw.slice(i + 1) }
  } catch { return null }
}

export function parseCookie(header) {
  const out = {}
  if (!header) return out
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=')
    if (i < 0) continue
    const k = part.slice(0, i).trim()
    if (!k) continue
    out[k] = decodeURIComponent(part.slice(i + 1).trim())
  }
  return out
}

export function makeAuth() {
  // 免密开发模式：default admin 无密码哈希时允许所有请求（保持原行为）
  function authDisabled() {
    return accounts.isAuthDisabled()
  }

  // 解析请求身份：返回 { ok, user: {id,username,role,sources} | null, enabled, via }
  async function check(req) {
    if (authDisabled()) {
      const admin = await accounts.findById('default')
      return { ok: true, enabled: false, via: 'disabled', user: accounts.publicUser(admin) }
    }
    const header = req.headers.authorization || ''
    // 1) Bearer token
    if (header.startsWith('Bearer ')) {
      const v = accounts.verifyToken(header.slice(7).trim())
      if (!v.ok) return { ok: false, enabled: true, via: 'token', reason: v.reason }
      const u = await accounts.findById(v.payload.uid)
      if (!u || (u.tokenVersion || 1) !== (v.payload.tv || 1)) return { ok: false, enabled: true, via: 'token', reason: 'stale' }
      return { ok: true, enabled: true, via: 'token', user: accounts.publicUser(u) }
    }
    // 2) Cookie token
    if (!header) {
      const cookies = parseCookie(req.headers.cookie)
      if (cookies.zt_token) {
        const v = accounts.verifyToken(cookies.zt_token)
        if (v.ok) {
          const u = await accounts.findById(v.payload.uid)
          if (u && (u.tokenVersion || 1) === (v.payload.tv || 1)) {
            return { ok: true, enabled: true, via: 'cookie', user: accounts.publicUser(u) }
          }
        }
      }
    }
    // 3) HTTP Basic（兼容）
    const cred = parseBasic(header)
    if (cred) {
      const u = await accounts.findByUsername(cred.user)
      if (u && accounts.verifyPassword(cred.pass, u.passHash)) {
        return { ok: true, enabled: true, via: 'basic', user: accounts.publicUser(u) }
      }
    }
    return { ok: false, enabled: true, via: 'none' }
  }

  function challenge(res) {
    res.writeHead(401, {
      'WWW-Authenticate': 'Basic realm="zues-ting", charset="UTF-8"',
      'Content-Type': 'application/json; charset=utf-8',
    })
    res.end(JSON.stringify({ error: '未登录或凭证无效' }))
  }

  return { check, challenge }
}

// 角色/权限辅助
export function isAdmin(user) { return !!user && user.role === 'admin' }
export function canAccessSource(user, sourceId) {
  if (!user) return false
  if (user.role === 'admin') return true
  return Array.isArray(user.sources) && user.sources.includes(sourceId)
}
