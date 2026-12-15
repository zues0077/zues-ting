// 集成测试：GET /api/history 扁平化 progress.json、倒序、limit/offset、finished 过滤、鉴权
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const NODE = process.execPath
const PORT = 19899 + Math.floor(Math.random() * 300)
const BASE = 'http://127.0.0.1:' + PORT
const USER = 'admin'
const PASS = 'testpass123'
const salt = crypto.randomBytes(16)
const hash = 'scrypt$' + salt.toString('hex') + '$' + crypto.scryptSync(PASS, salt, 32).toString('hex')
const AUTH = 'Basic ' + Buffer.from(USER + ':' + PASS).toString('base64')
const DATA_DIR = path.join(ROOT, 'data', '.test-history')
fs.rmSync(DATA_DIR, { recursive: true, force: true }) // 每次从干净数据开始，避免残留影响 total 断言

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
    try {
      const r = await fetch(BASE + '/healthz')
      if (r.ok) return
    } catch {}
    await new Promise(r => setTimeout(r, 150))
  }
  throw new Error('server 启动超时\n' + serverLog)
}

async function req(p, opts = {}, withAuth = true) {
  const headers = { ...(opts.headers || {}) }
  if (withAuth) headers.Authorization = AUTH
  if (opts.body && typeof opts.body !== 'string') { headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(opts.body) }
  const r = await fetch(BASE + p, { ...opts, headers })
  const txt = await r.text()
  let body
  try { body = JSON.parse(txt) } catch { body = txt }
  return { status: r.status, body }
}

let failed = false
function check(name, cond, extra) {
  if (cond) console.log('  ✓', name)
  else { console.log('  ✗', name, extra ?? ''); failed = true }
}

const H = (opts = {}) => ({ ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } })
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

try {
  await waitUp()
  console.log('server up on', PORT)

  console.log('\n[1] 鉴权与空数据')
  check('无认证 /api/history 401', (await req('/api/history', {}, false)).status === 401)
  let r = await req('/api/history')
  check('空进度返回空列表', r.status === 200 && Array.isArray(r.body.items) && r.body.items.length === 0 && r.body.total === 0, JSON.stringify(r.body))
  check('POST method 405', (await req('/api/history', { method: 'POST' }, true)).status === 405)

  console.log('\n[2] 写入进度并扁平化')
  const bookA = { id: 'lrts:1001', source: 'lrts', title: '书A', chaptersCount: 3 }
  const bookB = { id: 'lrts:1002', source: 'lrts', title: '书B', chaptersCount: 2 }
  await req('/api/bookshelf', { method: 'POST', body: bookA })
  await req('/api/bookshelf', { method: 'POST', body: bookB })
  const put = (bookId, chapterId, positionMs, durationMs, extra = {}) =>
    req('/api/progress', { method: 'PUT', body: { bookId, chapterId, positionMs, durationMs, ...extra } })
  await put('lrts:1001', 'lrts:ch1', 30000, 120000)          // 25%
  await sleep(5)
  await put('lrts:1001', 'lrts:ch2', 120000, 120000)        // 100% 听完
  await sleep(5)
  await put('lrts:1002', 'lrts:ch1', 60000, 240000)         // 25%

  r = await req('/api/history')
  const items = r.body.items
  check('三条记录、总数 3', r.body.total === 3 && items.length === 3, JSON.stringify(r.body))
  check('按 playedAt 倒序（书B 在前）', items[0].bookId === 'lrts:1002' && items[1].chapterId === 'lrts:ch2', JSON.stringify(items.map(x => [x.bookId, x.chapterId, x.playedAt])))
  check('按 playedAt 非递增', items.every((x, i) => i === 0 || items[i - 1].playedAt >= x.playedAt))
  const one = items.find(x => x.bookId === 'lrts:1001' && x.chapterId === 'lrts:ch1')
  check('字段齐全', one && one.source === 'lrts' && one.title === '书A' && one.positionMs === 30000 && one.durationMs === 120000 && Math.abs(one.percent - 25) < 0.1 && one.finished === false && typeof one.playedAt === 'number', JSON.stringify(one))
  check('chapterTitle 缺缓存时为空串', one && one.chapterTitle === '')
  const done = items.find(x => x.bookId === 'lrts:1001' && x.chapterId === 'lrts:ch2')
  check('听完标记 finished=true、percent=100', done && done.finished === true && done.percent === 100, JSON.stringify(done))

  console.log('\n[3] finished 过滤')
  r = await req('/api/history?finished=1')
  check('finished=1 仅 1 条', r.body.total === 1 && r.body.items.length === 1 && r.body.items[0].chapterId === 'lrts:ch2', JSON.stringify(r.body))
  r = await req('/api/history?finished=0')
  check('finished=0 为 2 条', r.body.total === 2 && r.body.items.every(x => x.finished === false), JSON.stringify(r.body))
  r = await req('/api/history?finished=all')
  check('非法 finished 值等同不过滤', r.body.total === 3)

  console.log('\n[4] 分页')
  r = await req('/api/history?limit=1')
  check('limit=1 返回 1 条、total=3', r.body.items.length === 1 && r.body.total === 3 && r.body.items[0].bookId === 'lrts:1002', JSON.stringify(r.body))
  r = await req('/api/history?limit=1&offset=1')
  check('offset=1 取到第二条', r.body.items.length === 1 && r.body.items[0].chapterId === 'lrts:ch2', JSON.stringify(r.body))
  r = await req('/api/history?limit=10&offset=99')
  check('越界 offset 返回空', r.body.items.length === 0 && r.body.total === 3, JSON.stringify(r.body))

  console.log('\n结果:', failed ? 'FAIL' : 'ALL_OK')
} catch (e) {
  console.error('测试异常:', e)
  failed = true
} finally {
  child.kill()
}

process.exit(failed ? 1 : 0)
