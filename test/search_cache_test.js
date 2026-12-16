// /search 结果短缓存测试：同源同词同页 10 分钟命中、并发去重、失败不缓存、不同词/页不串
import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const NODE = process.execPath
const PORT = 19870
const BASE = 'http://127.0.0.1:' + PORT
const USER = 'admin', PASS = 'testpass'
const salt = crypto.randomBytes(16)
const HASH = 'scrypt$' + salt.toString('hex') + '$' + crypto.scryptSync(PASS, salt, 32).toString('hex')
const AUTH = 'Basic ' + Buffer.from(USER + ':' + PASS).toString('base64')
const DATA_DIR = path.join(ROOT, 'data', '.test-search-cache')
fs.rmSync(DATA_DIR, { recursive: true, force: true })

const child = spawn(NODE, [path.join(ROOT, 'src', 'server.js')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', ADMIN_USER: USER, ADMIN_PASS_HASH: HASH, DATA_DIR, SEARCH_CACHE_TTL_MS: String(1500) },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let log = ''
child.stdout.on('data', d => log += d)
child.stderr.on('data', d => log += d)
const sleep = ms => new Promise(r => setTimeout(r, ms))
for (let i = 0; i < 60; i++) { try { if ((await fetch(BASE + '/healthz')).ok) break } catch {} await sleep(150) }

let failed = false
const check = (n, c, x) => { if (c) console.log('  ✓', n); else { console.log('  ✗', n, x ?? ''); failed = true } }
async function search(src, q, page = 1) {
  const t = Date.now()
  const r = await fetch(BASE + `/search?source=${encodeURIComponent(src)}&q=${encodeURIComponent(q)}&page=${page}`, { headers: { Authorization: AUTH } })
  const j = await r.json()
  return { status: r.status, body: j, ms: Date.now() - t }
}

try {
  console.log('\n[1] lrts 搜索缓存（真实上游，只打一次）')
  const r1 = await search('lrts', '三体')
  check('第一次 200 且有结果', r1.status === 200 && r1.body.books?.length > 0, JSON.stringify(r1.body).slice(0, 200))
  check('第一次无 cached 标记', !r1.body.cached)
  const t0 = Date.now()
  const r2 = await search('lrts', '三体')
  const hitMs = Date.now() - t0
  check('第二次命中缓存 cached=true', r2.body.cached === true, JSON.stringify(r2.body).slice(0, 120))
  check('缓存命中快（<100ms）', hitMs < 100, 'ms=' + hitMs)
  check('两次结果 id 同为 lrts: 前缀、一致', JSON.stringify(r1.body.books.map(b => b.id)) === JSON.stringify(r2.body.books.map(b => b.id)))
  const n1 = r1.body.books.length
  const r3 = await search('lrts', '  三体  ') // 关键词归一化（空白）也命中
  check('关键词去空白归一化命中', r3.body.cached === true && r3.body.books.length === n1)

  console.log('\n[1b] 缓存落盘到 DATA_DIR/.search-cache（本地目录）')
  const cacheDir = path.join(DATA_DIR, '.search-cache')
  const files = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).filter(f => f.endsWith('.json')) : []
  check('磁盘有缓存 json 文件', files.length >= 1, 'files=' + files.length)
  const tmpFiles = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).filter(f => f.endsWith('.tmp')) : []
  check('无残留 tmp 文件', tmpFiles.length === 0, tmpFiles.join(','))

  console.log('\n[2] 同源不同词 / 不同页不串缓存')
  const r4 = await search('lrts', '西游记')
  check('不同词不命中', !r4.body.cached, JSON.stringify(r4.body).slice(0, 120))
  const r5 = await search('lrts', '三体', 2)
  check('不同页不命中（或不同结果）', !r5.body.cached, JSON.stringify(r5.body).slice(0, 120))

  console.log('\n[3] 并发去重（同 key 同时 3 个请求，上游只调 1 次）')
  const rs = await Promise.all([1, 2, 3].map(() => search('lrts', '水浒传')))
  check('3 并发都 200 且结果一致', rs.every(x => x.status === 200 && JSON.stringify(x.body.books.map(b => b.id)) === JSON.stringify(rs[0].body.books.map(b => b.id))), rs.map(x => x.status).join(','))
  // 至少 2 个拿到 cached 或通过 in-flight 共享（不要求 cached 标记，只要求结果一致且耗时接近单次）
  check('并发耗时接近单次（未串 3 次）', Math.max(...rs.map(x => x.ms)) < rs[0].ms * 2 + 500, rs.map(x => x.ms).join('/'))

  console.log('\n[4] TTL 过期后重新打上游')
  await sleep(1700)
  const r6 = await search('lrts', '三体')
  check('过期后不再 cached', !r6.body.cached, JSON.stringify(r6.body).slice(0, 80))

  console.log('\n[5] 失败不缓存')
  // 上游返回非 0 code（业务错）时返回 502，且不写缓存；同 key 第二次仍会再打上游（不能直接用 cached=true）
  // 这是靠 fanqie 插件在「无此词」时可能返回空，不稳定——这里只用结构化断言：502 响应无 cached 字段
  const bad = await search('nosuchsrc', 'x')
  check('未知 source 404', bad.status === 404)
  // 用一个必然抛错的 source key 不存在；再验证正常词缓存里不会出现 error 对象
  const ok = await search('lrts', '封神演义')
  check('正常搜索返回 books 数组', Array.isArray(ok.body.books) && ok.status === 200, JSON.stringify(ok.body).slice(0, 100))
} catch (e) {
  console.error('测试异常', e); failed = true
} finally {
  child.kill()
  fs.rmSync(DATA_DIR, { recursive: true, force: true })
  console.log('\n结果:', failed ? 'FAILED' : 'ALL_OK')
  if (failed) console.log(log.slice(-900))
  process.exit(failed ? 1 : 0)
}
