// 账号存储与密码：data/users.json（零依赖，沿用 store 的原子写风格）+ scrypt 哈希
// 初始 admin 账号 id 沿用 'default'，其数据目录 data/users/default/ 保持原样；新账号目录 data/users/<id>/
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data')
const USERS_FILE = path.join(DATA_DIR, 'users.json')
const SECRET_FILE = path.join(DATA_DIR, '.auth-secret')

const ROLES = ['admin', 'user']
const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000

// ---------- 密码 ----------
export function hashPassword(pass) {
  const salt = crypto.randomBytes(16)
  return 'scrypt$' + salt.toString('hex') + '$' + crypto.scryptSync(String(pass), salt, 32).toString('hex')
}
export function verifyPassword(pass, hash) {
  if (!hash) return false
  const parts = String(hash).split('$')
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false
  let expected, actual
  try {
    expected = Buffer.from(parts[1], 'hex')
    const salt = expected
    const want = Buffer.from(parts[2], 'hex')
    actual = crypto.scryptSync(String(pass), salt, want.length)
    return want.length === actual.length && crypto.timingSafeEqual(want, actual)
  } catch { return false }
}

// ---------- 文件读写（串行锁 + 原子写） ----------
let lockTail = Promise.resolve()
async function withLock(fn) {
  const prev = lockTail
  let release
  const gate = new Promise(r => { release = r })
  lockTail = prev.then(() => gate)
  await prev
  try { return await fn() } finally { release() }
}

function emptyUsers() {
  return { version: 1, updatedAt: 0, users: [] }
}

async function readUsersFile() {
  try {
    const text = await fs.readFile(USERS_FILE, 'utf8')
    const obj = JSON.parse(text)
    if (!obj || !Array.isArray(obj.users)) return emptyUsers()
    obj.users = obj.users.filter(u => u && u.id && u.username)
    return obj
  } catch (e) {
    if (e.code === 'ENOENT') return emptyUsers()
    // 损坏：尝试 .bak
    try {
      const bak = JSON.parse(await fs.readFile(USERS_FILE + '.bak', 'utf8'))
      if (bak && Array.isArray(bak.users)) return bak
    } catch {}
    return emptyUsers()
  }
}

async function atomicWrite(file, obj) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = file + '.' + process.pid + '.' + crypto.randomUUID() + '.tmp'
  const fh = await fs.open(tmp, 'wx')
  try {
    await fh.writeFile(JSON.stringify(obj, null, 2), 'utf8')
    await fh.sync()
  } finally { await fh.close() }
  await fs.rename(tmp, file)
}

async function writeUsersFile(obj) {
  obj.version = 1
  obj.updatedAt = Date.now()
  // 备份上一版
  try { await fs.copyFile(USERS_FILE, USERS_FILE + '.bak') } catch {}
  await atomicWrite(USERS_FILE, obj)
}

// ---------- 种子初始化 ----------
// users.json 不存在/为空时：用 ADMIN_USER / ADMIN_PASS_HASH 环境变量生成第一个 admin（id 保持 'default'）
// 环境变量也未配（本地开发无鉴权模式）时同样建 admin + 空哈希，允许免密登录
let initialized = false
export async function initAccounts() {
  return withLock(async () => {
    const data = await readUsersFile()
    if (data.users.length) {
      _cache = data
      initialized = true
      return { seeded: false, users: data.users.length }
    }
    const envUser = process.env.ADMIN_USER || 'admin'
    const envHash = process.env.ADMIN_PASS_HASH || ''
    data.users.push({
      id: 'default', username: envUser, passHash: envHash, role: 'admin',
      sources: [], createdAt: Date.now(),
    })
    await writeUsersFile(data)
    _cache = data
    initialized = true
    return { seeded: true, users: 1 }
  })
}

export function isAuthDisabled() {
  // 没有任何可校验的密码哈希时 = 开发免密模式（admin 账号 passHash 为空）
  const admin = _cache.users.find(u => u.id === 'default')
  return !admin || !admin.passHash
}
// 轻量内存缓存（每次读写都从文件刷新，单实例自用足够）
let _cache = { users: [] }
async function reload() {
  const d = await readUsersFile()
  _cache = d
  return d
}
export async function all() {
  const d = await reload()
  return d.users.slice()
}
export function getCached(id) {
  return _cache.users.find(u => u.id === id) || null
}
export async function findById(id) {
  await reload()
  return _cache.users.find(u => u.id === id) || null
}
export async function findByUsername(username) {
  await reload()
  const name = String(username || '').toLowerCase()
  return _cache.users.find(u => String(u.username).toLowerCase() === name) || null
}
export function publicUser(u) {
  if (!u) return null
  return { id: u.id, username: u.username, role: u.role, sources: u.sources || [], createdAt: u.createdAt || 0 }
}

// 新建用户；返回 { user } 或 { error, status }
export async function createUser({ username, password, role = 'user', sources = [] }) {
  const name = String(username || '').trim()
  if (!name) return { error: '缺用户名', status: 400 }
  if (name.length > 32) return { error: '用户名过长', status: 400 }
  const r = ROLES.includes(role) ? role : null
  if (!r) return { error: '角色无效', status: 400 }
  if (typeof password !== 'string' || password.length < 1) return { error: '缺密码', status: 400 }
  return withLock(async () => {
    const data = await readUsersFile()
    const low = name.toLowerCase()
    if (data.users.some(u => u.username.toLowerCase() === low)) return { error: '用户名已存在', status: 409 }
    const u = {
      id: 'u_' + crypto.randomBytes(4).toString('hex'),
      username: name,
      passHash: hashPassword(password),
      role: r,
      sources: Array.isArray(sources) ? sources.map(String) : [],
      createdAt: Date.now(),
      tokenVersion: 1,
    }
    data.users.push(u)
    await writeUsersFile(data)
    await reload()
    return { user: u }
  })
}

// 更新用户：可改 username/password/role/sources
export async function updateUser(id, patch = {}) {
  return withLock(async () => {
    const data = await readUsersFile()
    const u = data.users.find(x => x.id === id)
    if (!u) return { error: '用户不存在', status: 404 }
    if (patch.username !== undefined) {
      const name = String(patch.username || '').trim()
      if (!name) return { error: '缺用户名', status: 400 }
      if (name.length > 32) return { error: '用户名过长', status: 400 }
      if (data.users.some(x => x.id !== id && x.username.toLowerCase() === name.toLowerCase())) {
        return { error: '用户名已存在', status: 409 }
      }
      u.username = name
    }
    if (patch.password !== undefined) {
      if (typeof patch.password !== 'string' || !patch.password.length) return { error: '密码无效', status: 400 }
      u.passHash = hashPassword(patch.password)
      u.tokenVersion = (u.tokenVersion || 1) + 1 // 改密码后旧 token 失效
    }
    if (patch.role !== undefined) {
      if (!ROLES.includes(patch.role)) return { error: '角色无效', status: 400 }
      if (patch.role !== 'admin' && u.role === 'admin') {
        // 降级前检查是否最后一个 admin
        const admins = data.users.filter(x => x.role === 'admin')
        if (admins.length <= 1) return { error: '不能降级最后一个管理账号', status: 400 }
      }
      if (patch.role !== u.role) {
        u.role = patch.role
        u.tokenVersion = (u.tokenVersion || 1) + 1 // 角色变化，旧 token 失效
      }
    }
    if (patch.sources !== undefined) {
      u.sources = Array.isArray(patch.sources) ? patch.sources.map(String) : []
    }
    await writeUsersFile(data)
    await reload()
    return { user: u }
  })
}

export async function deleteUser(id, actorId) {
  return withLock(async () => {
    const data = await readUsersFile()
    const idx = data.users.findIndex(x => x.id === id)
    if (idx < 0) return { error: '用户不存在', status: 404 }
    if (id === actorId) return { error: '不能删除自己的账号', status: 400 }
    const target = data.users[idx]
    if (target.role === 'admin' && data.users.filter(x => x.role === 'admin').length <= 1) {
      return { error: '不能删除最后一个管理账号', status: 400 }
    }
    data.users.splice(idx, 1)
    await writeUsersFile(data)
    await reload()
    return { ok: true, id }
  })
}

// ---------- token（HMAC-SHA256 自包含，零依赖） ----------
let secret = null
function loadSecret() {
  if (secret) return secret
  try {
    secret = fsSync.readFileSync(SECRET_FILE)
    if (secret.length >= 16) return secret
  } catch {}
  secret = crypto.randomBytes(32)
  try {
    fsSync.mkdirSync(path.dirname(SECRET_FILE), { recursive: true })
    fsSync.writeFileSync(SECRET_FILE, secret, { mode: 0o600 })
  } catch {}
  return secret
}
function b64url(buf) { return Buffer.from(buf).toString('base64url') }
function sign(payloadB64) {
  return crypto.createHmac('sha256', loadSecret()).update(payloadB64).digest('base64url')
}
export function signToken(user) {
  const payload = { uid: user.id, tv: user.tokenVersion || 1, iat: Date.now(), exp: Date.now() + TOKEN_TTL_MS }
  const p = b64url(JSON.stringify(payload))
  return p + '.' + sign(p)
}
// 校验 token：返回 { ok, payload } 或 { ok:false, reason }
export function verifyToken(token) {
  if (!token || typeof token !== 'string') return { ok: false, reason: 'empty' }
  const i = token.lastIndexOf('.')
  if (i <= 0) return { ok: false, reason: 'malformed' }
  const p = token.slice(0, i)
  const sig = token.slice(i + 1)
  const expect = sign(p)
  const a = Buffer.from(sig)
  const b = Buffer.from(expect)
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'bad_sig' }
  let payload
  try { payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')) } catch { return { ok: false, reason: 'bad_payload' } }
  if (!payload || !payload.uid || !payload.exp) return { ok: false, reason: 'bad_payload' }
  if (Date.now() > payload.exp) return { ok: false, reason: 'expired' }
  return { ok: true, payload }
}

export const paths = { DATA_DIR, USERS_FILE, SECRET_FILE }
export { TOKEN_TTL_MS }
