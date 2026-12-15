// 账号密码认证：HTTP Basic Auth + scrypt 密码哈希（Node 内置，零依赖）
// 密码只存哈希，不落明文；用 timingSafeEqual 防时序攻击
import crypto from 'node:crypto'

const USER = process.env.ADMIN_USER || 'admin'
const PASS_HASH = process.env.ADMIN_PASS_HASH || ''

// 校验 Authorization: Basic xxx
function parseBasic(header) {
  if (!header || !header.startsWith('Basic ')) return null
  try {
    const raw = Buffer.from(header.slice(6), 'base64').toString('utf8')
    const i = raw.indexOf(':')
    if (i < 0) return null
    return { user: raw.slice(0, i), pass: raw.slice(i + 1) }
  } catch { return null }
}

// 校验密码：hash 格式为 scrypt$salt$hex（salt 为 hex）
function verifyPassword(pass, hash) {
  const parts = hash.split('$')
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false
  const salt = Buffer.from(parts[1], 'hex')
  const expected = Buffer.from(parts[2], 'hex')
  const actual = crypto.scryptSync(pass, salt, expected.length)
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual)
}

export function makeAuth() {
  const enabled = !!PASS_HASH
  function check(req) {
    if (!enabled) return { ok: true, enabled: false } // 未配置哈希时不校验（本地开发）
    const cred = parseBasic(req.headers.authorization)
    if (!cred || cred.user !== USER || !verifyPassword(cred.pass, PASS_HASH)) {
      return { ok: false, enabled: true }
    }
    return { ok: true, enabled: true }
  }
  function challenge(res) {
    res.writeHead(401, {
      'WWW-Authenticate': 'Basic realm="zues-ting", charset="UTF-8"',
      'Content-Type': 'text/plain; charset=utf-8',
    })
    res.end('Unauthorized')
  }
  return { check, challenge, enabled, user: USER }
}
