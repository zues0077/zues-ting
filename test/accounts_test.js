// 多账号测试：登录 token / Basic 兼容、用户管理 CRUD、数据隔离、音源权限、admin-only
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const NODE = process.execPath
const PORT = 20199 + Math.floor(Math.random() * 300)
const BASE = 'http://127.0.0.1:' + PORT
const USER = 'admin'
const PASS = 'testpass123'
const salt = crypto.randomBytes(16)
const hash = 'scrypt$' + salt.toString('hex') + '$' + crypto.scryptSync(PASS, salt, 32).toString('hex')
const BASIC = 'Basic ' + Buffer.from(USER + ':' + PASS).toString('base64')
const DATA_DIR = path.join(ROOT, 'data', '.test-accounts')
fs.rmSync(DATA_DIR, { recursive: true, force: true })

const child = spawn(NODE, [path.join(ROOT, 'src', 'server.js')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', ADMIN_USER: USER, ADMIN_PASS_HASH: hash, DATA_DIR },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let serverLog = ''
child.stdout.on('data', d => serverLog += d)
child.stderr.on('data', d => serverLog += d)

async function waitUp() {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(BASE + '/healthz')).ok) return } catch {}
    await new Promise(r => setTimeout(r, 150))
  }
  throw new Error('server 启动超时\n' + serverLog)
}

async function req(p, opts = {}, auth = BASIC) {
  const headers = { ...(opts.headers || {}) }
  if (auth) headers.Authorization = auth
  if (opts.body && typeof opts.body !== 'string') { headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(opts.body) }
  const r = await fetch(BASE + p, { ...opts, headers })
  const txt = await r.text()
  let body
  try { body = JSON.parse(txt) } catch { body = txt }
  return { status: r.status, body, headers: r.headers }
}

let failed = false
function check(name, cond, extra) {
  if (cond) console.log('  ✓', name)
  else { console.log('  ✗', name, extra ?? ''); failed = true }
}

const bearer = (t) => t ? 'Bearer ' + t : ''
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

try {
  await waitUp()
  console.log('server up on', PORT)

  console.log('\n[1] 登录与 token')
  let r = await req('/api/auth/login', { method: 'POST', body: { username: USER, password: 'wrong' } }, null)
  check('错密码 401', r.status === 401, JSON.stringify(r.body))
  r = await req('/api/auth/login', { method: 'POST', body: { username: USER, password: PASS } }, null)
  check('admin 登录成功、返回 token 与角色', r.status === 200 && r.body.token && r.body.user?.role === 'admin' && r.body.user?.username === USER, JSON.stringify(r.body).slice(0, 200))
  const adminToken = r.body.token
  check('登录响应含 HttpOnly Cookie', /zt_token=/.test(r.headers.get('set-cookie') || '') && /HttpOnly/i.test(r.headers.get('set-cookie') || ''))
  const adminBearer = bearer(adminToken)
  r = await req('/api/auth/me', {}, adminBearer)
  check('/api/auth/me 返回当前用户', r.status === 200 && r.body.user?.role === 'admin')
  r = await req('/api/auth/me', {}, null)
  check('未登录 /api/auth/me 401', r.status === 401)
  r = await req('/api/auth/me', {}, 'Bearer bad.token')
  check('伪造 token 401', r.status === 401)
  r = await req('/api/bookshelf', {}, null)
  check('未登录业务接口 401', r.status === 401)
  r = await req('/api/bookshelf', {}, BASIC)
  check('Basic 兼容仍可访问业务接口', r.status === 200, JSON.stringify(r.body))
  r = await req('/api/users', {}, BASIC)
  check('Basic admin 也可管理用户', r.status === 200)

  console.log('\n[2] 用户管理与权限')
  r = await req('/api/users', { method: 'POST', body: { username: 'alice', password: 'alicepass', role: 'user', sources: ['lrts'] } }, BASIC)
  check('创建普通账号 alice', r.status === 201 && r.body.user?.role === 'user' && Array.isArray(r.body.user?.sources) && r.body.user.sources.includes('lrts'), JSON.stringify(r.body))
  const alice = r.body.user
  check('用户响应不含密码哈希', !('passHash' in (r.body.user || {})) && !('password' in (r.body.user || {})))
  r = await req('/api/users', { method: 'POST', body: { username: 'alice', password: 'x', role: 'user' } }, BASIC)
  check('重复用户名 409', r.status === 409)
  r = await req('/api/users', { method: 'POST', body: { username: 'boss2', password: 'p2', role: 'admin' } }, BASIC)
  check('创建新管理员 boss2', r.status === 201 && r.body.user?.role === 'admin')
  const boss2 = r.body.user

  // alice 登录
  r = await req('/api/auth/login', { method: 'POST', body: { username: 'alice', password: 'alicepass' } }, null)
  check('普通账号登录', r.status === 200 && r.body.user?.role === 'user')
  const aliceToken = r.body.token
  const aliceBearer = bearer(aliceToken)

  r = await req('/api/users', {}, aliceBearer)
  check('普通账号不能列出用户 403', r.status === 403, JSON.stringify(r.body))
  r = await req('/api/users', { method: 'POST', body: { username: 'x', password: 'y' } }, aliceBearer)
  check('普通账号不能创建用户 403', r.status === 403)
  r = await req('/api/plugins', {}, aliceBearer)
  check('普通账号访问 /api/plugins 403', r.status === 403, JSON.stringify(r.body))
  r = await req('/api/logs', {}, aliceBearer)
  check('普通账号访问 /api/logs 403', r.status === 403)
  r = await req('/sources', {}, aliceBearer)
  check('普通账号 /sources 只含授权源 lrts', r.status === 200 && r.body.sources?.length === 1 && r.body.sources[0].id === 'lrts', JSON.stringify(r.body))
  r = await req('/search?source=lrts&q=test', {}, aliceBearer)
  check('普通账号访问已授权源 /search 非 403（可能 502 上游）', r.status !== 403, String(r.status))
  r = await req('/search?source=other&q=test', {}, aliceBearer)
  check('普通账号访问未授权源 403', r.status === 403)

  // 只授权另一个 fake 源时 lrts 应 403
  r = await req('/api/users/' + encodeURIComponent(alice.id), { method: 'PATCH', body: { sources: [] } }, BASIC)
  check('管理员清空 alice 音源权限', r.status === 200 && r.body.user?.sources?.length === 0)
  r = await req('/sources', {}, aliceBearer)
  check('无授权源时 /sources 空', r.status === 200 && r.body.sources?.length === 0, JSON.stringify(r.body))
  r = await req('/search?source=lrts&q=test', {}, aliceBearer)
  check('无授权源时 /search 403', r.status === 403)

  console.log('\n[3] 数据隔离（书架/进度/历史/设置）')
  r = await req('/api/bookshelf', { method: 'POST', body: { id: 'lrts:9001', source: 'lrts', title: '管理员的书' } }, BASIC)
  check('admin 加书', r.status === 200)
  r = await req('/api/bookshelf', { method: 'POST', body: { id: 'lrts:9002', source: 'lrts', title: 'alice的书' } }, aliceBearer)
  check('alice 加书', r.status === 200)
  r = await req('/api/bookshelf', {}, BASIC)
  check('admin 书架只看到自己的书', r.body.items?.length === 1 && r.body.items[0].id === 'lrts:9001', JSON.stringify(r.body.items?.map(x => x.id)))
  r = await req('/api/bookshelf', {}, aliceBearer)
  check('alice 书架只看到自己的书', r.body.items?.length === 1 && r.body.items[0].id === 'lrts:9002', JSON.stringify(r.body.items?.map(x => x.id)))

  await req('/api/progress', { method: 'PUT', body: { bookId: 'lrts:9001', chapterId: 'lrts:9001|1', positionMs: 1000, durationMs: 10000, title: '管理员的书' } }, BASIC)
  await req('/api/progress', { method: 'PUT', body: { bookId: 'lrts:9002', chapterId: 'lrts:9002|1', positionMs: 2000, durationMs: 10000, title: 'alice的书' } }, aliceBearer)
  r = await req('/api/history', {}, BASIC)
  check('admin 历史只有自己的', r.body.total === 1 && r.body.items[0].bookId === 'lrts:9001', JSON.stringify(r.body))
  r = await req('/api/history', {}, aliceBearer)
  check('alice 历史只有自己的', r.body.total === 1 && r.body.items[0].bookId === 'lrts:9002', JSON.stringify(r.body))
  r = await req('/api/progress/continue', {}, BASIC)
  check('admin 续播只有自己的', r.body.items?.length === 1 && r.body.items[0].bookId === 'lrts:9001', JSON.stringify(r.body.items?.map(x => x.bookId)))

  await req('/api/settings', { method: 'PUT', body: { values: { playback: { autoNext: false } } } }, BASIC)
  await req('/api/settings', { method: 'PUT', body: { values: { playback: { autoNext: true, speed: 1.5 } } } }, aliceBearer)
  r = await req('/api/settings', {}, BASIC)
  check('admin 设置未被 alice 覆盖', r.body.settings?.playback?.autoNext === false && r.body.settings?.playback?.speed !== 1.5, JSON.stringify(r.body.settings?.playback))
  r = await req('/api/settings', {}, aliceBearer)
  check('alice 设置独立', r.body.settings?.playback?.speed === 1.5)

  console.log('\n[4] 改密码/角色与 token 失效')
  r = await req('/api/users/' + encodeURIComponent(alice.id), { method: 'PATCH', body: { password: 'newpass456' } }, BASIC)
  check('管理员改 alice 密码', r.status === 200)
  r = await req('/api/bookshelf', {}, aliceBearer)
  check('改密码后旧 token 失效 401', r.status === 401, JSON.stringify(r.body))
  r = await req('/api/auth/login', { method: 'POST', body: { username: 'alice', password: 'newpass456' } }, null)
  check('新密码登录成功', r.status === 200)
  const aliceToken2 = r.body.token
  const aliceBearer2 = bearer(aliceToken2)
  r = await req('/api/users/' + encodeURIComponent(alice.id), { method: 'PATCH', body: { role: 'admin' } }, BASIC)
  check('提升 alice 为管理员', r.status === 200 && r.body.user?.role === 'admin')
  r = await req('/api/bookshelf', {}, aliceBearer2)
  check('角色变更后旧 token 失效 401', r.status === 401)
  r = await req('/api/auth/login', { method: 'POST', body: { username: 'alice', password: 'newpass456' } }, null)
  check('重新登录后', r.status === 200 && r.body.user?.role === 'admin')
  const aliceAdminToken = r.body.token
  r = await req('/api/users', {}, bearer(aliceAdminToken))
  check('新管理员可访问用户管理', r.status === 200)
  // 降回普通账号
  r = await req('/api/users/' + encodeURIComponent(alice.id), { method: 'PATCH', body: { role: 'user' } }, BASIC)
  check('降级 alice 回普通账号', r.status === 200 && r.body.user?.role === 'user')

  console.log('\n[5] 删除保护')
  r = await req('/api/users/' + encodeURIComponent('default'), { method: 'DELETE' }, BASIC)
  check('不能删自己 400', r.status === 400, JSON.stringify(r.body))
  // 把 boss2 删掉，剩 admin(default) 一个管理员
  r = await req('/api/users/' + encodeURIComponent(boss2.id), { method: 'DELETE' }, BASIC)
  check('删除其他管理员 boss2', r.status === 200)
  r = await req('/api/users/' + encodeURIComponent('default'), { method: 'PATCH', body: { role: 'user' } }, BASIC)
  check('不能降级最后一个管理员', r.status === 400, JSON.stringify(r.body))
  r = await req('/api/users/' + encodeURIComponent(alice.id), { method: 'DELETE' }, BASIC)
  check('删除普通账号 alice', r.status === 200)
  r = await req('/api/auth/login', { method: 'POST', body: { username: 'alice', password: 'newpass456' } }, null)
  check('被删账号无法登录', r.status === 401)

  console.log('\n[6] 旧数据归属：default 目录仍是 admin 的目录')
  const adminShelf = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'users', 'default', 'bookshelf.json'), 'utf8'))
  check('admin 数据在 data/users/default（未迁移）', adminShelf.items?.some(i => i.id === 'lrts:9001'))
  check('alice 数据在自己的目录', fs.existsSync(path.join(DATA_DIR, 'users', alice.id, 'bookshelf.json')))
  check('users.json 已落盘', fs.existsSync(path.join(DATA_DIR, 'users.json')))

  console.log('\n结果:', failed ? 'FAIL' : 'ALL_OK')
} catch (e) {
  console.error('测试异常:', e)
  failed = true
} finally {
  child.kill()
  await sleep(50)
}

process.exit(failed ? 1 : 0)
