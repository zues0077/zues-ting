// 集成测试：spawn server 到临时端口，验证三接口 + 书架/进度/设置 + 鉴权 + 静态回退
import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const NODE = process.execPath
const PORT = 19599 + Math.floor(Math.random() * 300)
const BASE = 'http://127.0.0.1:' + PORT
const USER = 'admin'
const PASS = 'testpass123'
// 独立目录（原与 ops_test 共用 .test-run 会互相污染）
import fs from 'node:fs'
const DATA_DIR = path.join(ROOT, 'data', '.test-api')
fs.rmSync(DATA_DIR, { recursive: true, force: true })
// scrypt$salt$hex — 由 tools/hashpass.js 风格生成
import crypto from 'node:crypto'
const salt = crypto.randomBytes(16)
const hash = 'scrypt$' + salt.toString('hex') + '$' + crypto.scryptSync(PASS, salt, 32).toString('hex')
const AUTH = 'Basic ' + Buffer.from(USER + ':' + PASS).toString('base64')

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
  const r = await fetch(BASE + p, { ...opts, headers })
  let body
  const txt = await r.text()
  try { body = JSON.parse(txt) } catch { body = txt }
  return { status: r.status, body, headers: r.headers }
}

let failed = false
function check(name, cond, extra) {
  if (cond) console.log('  ✓', name)
  else { console.log('  ✗', name, extra ?? ''); failed = true }
}

try {
  await waitUp()
  console.log('server up on', PORT)

  console.log('\n[1] 鉴权与三接口回归')
  check('healthz 免认证 200', (await req('/healthz', {}, false)).status === 200)
  const noAuth = await req('/sources', {}, false)
  check('无密码 /sources 401', noAuth.status === 401)
  check('错密码 401', (await req('/sources', { headers: { Authorization: 'Basic ' + Buffer.from('admin:wrong').toString('base64') } }, false)).status === 401)
  const sources = await req('/sources')
  check('正确密码 /sources 200 且含 lrts', sources.status === 200 && sources.body.sources?.some(s => s.id === 'lrts'), JSON.stringify(sources.body))

  console.log('\n[2] 书架 CRUD')
  const book = { id: 'lrts:24186919', source: 'lrts', title: '白眉大侠', author: '单田芳', cover: 'http://x/c.jpg', favorite: true, tags: ['评书'] }
  let r = await req('/api/bookshelf', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(book) })
  check('加书架 200', r.status === 200 && r.body.item?.id === book.id, JSON.stringify(r.body))
  r = await req('/api/bookshelf')
  check('书架列表含该书', r.body.items?.length === 1 && r.body.items[0].title === '白眉大侠', JSON.stringify(r.body))
  r = await req('/api/bookshelf?favorite=1')
  check('收藏筛选命中', r.body.total === 1)
  r = await req('/api/bookshelf/' + encodeURIComponent(book.id), { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ favorite: false }) })
  check('PATCH 改收藏', r.body.item?.favorite === false, JSON.stringify(r.body))

  console.log('\n[3] 进度上报与续播')
  const chapterId = 'lrts:2418691900000001|24186919|1'
  r = await req('/api/progress', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ bookId: book.id, chapterId, positionMs: 30000, durationMs: 120000, title: '白眉大侠' }) })
  check('上报进度 200', r.status === 200 && r.body.percent === 25, JSON.stringify(r.body))
  r = await req('/api/progress/continue')
  check('续播列表含该书且25%', r.body.items?.some(x => x.bookId === book.id && x.percent === 25), JSON.stringify(r.body))
  r = await req('/api/progress/' + encodeURIComponent(book.id))
  check('单本进度查询', r.status === 200 && r.body.chapters?.[chapterId]?.positionMs === 30000)

  console.log('\n[4] 设置')
  r = await req('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ values: { playback: { speed: 1.5 } } }) })
  check('设置合并保存', r.body.settings?.playback?.speed === 1.5 && r.body.settings?.ui?.theme === 'dark', JSON.stringify(r.body))
  r = await req('/api/settings')
  check('设置读回', r.body.settings?.playback?.speed === 1.5)

  console.log('\n[5] 静态托管与 SPA fallback')
  r = await req('/', {}, false)
  const homeHtml = String(r.body)
  check('首页 200 html', r.status === 200 && /<!doctype html/i.test(homeHtml), homeHtml.slice(0, 80))
  check('首页是 Vue 构建产物(含 assets)', /\/assets\//.test(homeHtml), homeHtml.slice(0, 200))
  // SPA fallback：深链刷新应返回 index.html
  r = await req('/book/lrts%3A24186919', {}, false)
  check('SPA 深链 fallback 返回 html', r.status === 200 && /<!doctype html/i.test(String(r.body)))
  // assets 正确 MIME
  const m = homeHtml.match(/\/assets\/[^"']+\.js/)
  if (m) {
    const ar = await fetch(BASE + m[0])
    check('assets js 的 Content-Type', ar.status === 200 && /javascript/.test(ar.headers.get('content-type') || ''), ar.headers.get('content-type'))
  }
  // API 404 不能被 fallback 成 html
  r = await req('/api/nope')
  check('未知 API 返回 JSON 404', r.status === 404 && r.body.error === 'api not found', JSON.stringify(r.body))

  console.log('\n结果:', failed ? 'FAIL' : 'ALL_OK')
} catch (e) {
  console.error('测试异常:', e)
  failed = true
} finally {
  child.kill()
}

process.exit(failed ? 1 : 0)
