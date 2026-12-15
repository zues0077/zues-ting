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

  console.log('\n[5] 章节标题回写（PATCH chapters）')
  r = await req('/api/bookshelf/lrts%3A1001', { method: 'PATCH', body: { chapters: { 'lrts:ch1': '第一章 初入江湖', 'lrts:ch2': '第二章 风云再起', '': '空key应丢弃', 'lrts:ch3': '' } } })
  check('PATCH chapters 200', r.status === 200 && r.body.item?.id === 'lrts:1001', JSON.stringify(r.body))
  check('响应不带 chapters 字段', r.body.item && !('chapters' in r.body.item), JSON.stringify(Object.keys(r.body.item || {})))
  r = await req('/api/history?finished=0&limit=200')
  let hit = r.body.items.find(x => x.bookId === 'lrts:1001' && x.chapterId === 'lrts:ch1')
  check('回写后 history 返回章节标题', hit && hit.chapterTitle === '第一章 初入江湖', JSON.stringify(hit))
  const hit2 = (await req('/api/history')).body.items.find(x => x.bookId === 'lrts:1001' && x.chapterId === 'lrts:ch2')
  check('另一章也带标题', hit2 && hit2.chapterTitle === '第二章 风云再起', JSON.stringify(hit2))
  r = await req('/api/history')
  const noTitle = r.body.items.find(x => x.bookId === 'lrts:1002')
  check('无缓存的书仍回退空串', noTitle && noTitle.chapterTitle === '', JSON.stringify(noTitle))

  // 书架 GET 不带 chapters（响应/缓存不膨胀）
  const shelf = (await req('/api/bookshelf')).body.items
  const sA = shelf.find(i => i.id === 'lrts:1001')
  check('书架 GET 不带 chapters、保留其他字段', sA && !('chapters' in sA) && sA.title === '书A' && sA.tags.length === 0, JSON.stringify(sA))
  // POST 重新加书不丢已缓存 chapters
  await req('/api/bookshelf', { method: 'POST', body: { ...bookA, favorite: true } })
  r = await req('/api/history')
  check('POST 幂等更新后章节标题仍在', r.body.items.find(x => x.bookId === 'lrts:1001' && x.chapterId === 'lrts:ch1')?.chapterTitle === '第一章 初入江湖')

  // 旧数组形态兼容：直接放一个数组到书架条目（用 PATCH 无法造数组，因 normChapters 会规范化；改为验证数组输入也能被规范化成映射）
  r = await req('/api/bookshelf/lrts%3A1002', { method: 'PATCH', body: { chapters: [{ id: 'lrts:ch1', title: 'B1章' }, { id: 'lrts:ch2', title: 'B2章' }] } })
  check('数组形态输入被规范化', r.status === 200)
  r = await req('/api/history?limit=200')
  check('数组形态回写后 B 书带标题', r.body.items.find(x => x.bookId === 'lrts:1002')?.chapterTitle === 'B1章', JSON.stringify(r.body.items.find(x => x.bookId === 'lrts:1002')))

  // 超长标题截断 & 数量上限
  const many = {}
  for (let i = 0; i < 2100; i++) many['x:' + i] = 'T' + i
  await req('/api/bookshelf/lrts%3A1002', { method: 'PATCH', body: { chapters: many } })
  const raw = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'users', 'default', 'bookshelf.json'), 'utf8'))
  const stored = raw.items.find(i => i.id === 'lrts:1002').chapters
  check('章节数量上限 2000', stored && Object.keys(stored).length === 2000, String(Object.keys(stored || {}).length))
  r = await req('/api/bookshelf/lrts%3A1002', { method: 'PATCH', body: { chapters: { 'k:1': 'x'.repeat(500) } } })
  const raw2 = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'users', 'default', 'bookshelf.json'), 'utf8'))
  check('标题长度截断 200', raw2.items.find(i => i.id === 'lrts:1002').chapters['k:1']?.length === 200)
  r = await req('/api/bookshelf/lrts%3A1002', { method: 'PATCH', body: { chapters: {} } })
  const raw3 = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'users', 'default', 'bookshelf.json'), 'utf8'))
  check('空 chapters 清除字段', !('chapters' in raw3.items.find(i => i.id === 'lrts:1002')))
  check('清空后 history 回退空串', (await req('/api/history')).body.items.find(x => x.bookId === 'lrts:1002')?.chapterTitle === '')

  console.log('\n结果:', failed ? 'FAIL' : 'ALL_OK')
} catch (e) {
  console.error('测试异常:', e)
  failed = true
} finally {
  child.kill()
}

process.exit(failed ? 1 : 0)
