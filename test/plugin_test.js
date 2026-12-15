// 二期集成测试：插件列表/探活/启停/配置/日志
import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const NODE = process.execPath
const PORT = 19850
const BASE = 'http://127.0.0.1:' + PORT
const USER = 'admin', PASS = 'testpass'
const salt = crypto.randomBytes(16)
const HASH = 'scrypt$' + salt.toString('hex') + '$' + crypto.scryptSync(PASS, salt, 32).toString('hex')
const AUTH = 'Basic ' + Buffer.from(USER + ':' + PASS).toString('base64')

const child = spawn(NODE, [path.join(ROOT, 'src', 'server.js')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', ADMIN_USER: USER, ADMIN_PASS_HASH: HASH, DATA_DIR: path.join(ROOT, 'data', '.ptest'), GITHUB_TOKEN: '' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let log = ''
child.stdout.on('data', d => log += d)
child.stderr.on('data', d => log += d)

async function waitUp() {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(BASE + '/healthz')).ok) return } catch {}
    await new Promise(r => setTimeout(r, 150))
  }
  throw new Error('启动超时\n' + log)
}
async function req(p, opts = {}, auth = true) {
  const headers = { ...(opts.headers || {}) }
  if (auth) headers.Authorization = AUTH
  if (opts.body && typeof opts.body !== 'string') { headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(opts.body) }
  const r = await fetch(BASE + p, { ...opts, headers })
  const txt = await r.text()
  let body; try { body = JSON.parse(txt) } catch { body = txt }
  return { status: r.status, body }
}
let failed = false
const check = (n, c, x) => { if (c) console.log('  ✓', n); else { console.log('  ✗', n, x ?? ''); failed = true } }

try {
  await waitUp()
  console.log('server up', PORT)

  console.log('\n[1] 插件列表')
  let r = await req('/api/plugins')
  check('列表含 lrts', r.body.plugins?.some(p => p.id === 'lrts'), JSON.stringify(r.body))
  check('lrts enabled', r.body.plugins?.find(p => p.id === 'lrts')?.enabled === true)
  check('githubConfigured 字段', typeof r.body.githubConfigured === 'boolean')
  console.log('  probe state:', r.body.plugins?.find(p => p.id === 'lrts')?.probe)

  console.log('\n[2] 探活（真实链路）')
  r = await req('/api/plugins/lrts/probe', { method: 'POST' })
  check('单插件探活返回 green', r.body.status === 'green', JSON.stringify(r.body))
  check('三阶段都 ok', r.body.stages?.search?.ok && r.body.stages?.chapters?.ok && r.body.stages?.audio?.ok, JSON.stringify(r.body.stages))
  r = await req('/api/plugins/probe/status?detail=1')
  check('探活状态持久化', r.body.items?.find(x => x.id === 'lrts')?.status === 'green', JSON.stringify(r.body))

  console.log('\n[3] 配置读写')
  r = await req('/api/plugins/lrts/config')
  check('读配置(空schema)', r.status === 200 && r.body.schema, JSON.stringify(r.body))
  r = await req('/api/plugins/lrts/config', { method: 'PUT', body: { values: { testKey: 'hello' } } })
  check('保存配置', r.status === 200)
  r = await req('/api/plugins/lrts/config')
  check('配置读回', r.body.config?.testKey === 'hello', JSON.stringify(r.body))

  console.log('\n[4] 启停')
  r = await req('/api/plugins/lrts/state', { method: 'PUT', body: { enabled: false } })
  check('禁用 lrts', r.body.plugins?.find(p => p.id === 'lrts')?.enabled === false, JSON.stringify(r.body))
  r = await req('/sources')
  check('禁用后 /sources 不含 lrts', !r.body.sources?.some(s => s.id === 'lrts'), JSON.stringify(r.body))
  r = await req('/api/plugins/lrts/state', { method: 'PUT', body: { enabled: true } })
  check('重新启用 lrts', r.body.plugins?.find(p => p.id === 'lrts')?.enabled === true)
  r = await req('/sources')
  check('启用后 /sources 含 lrts', r.body.sources?.some(s => s.id === 'lrts'))

  console.log('\n[5] 日志')
  r = await req('/api/logs?limit=50')
  check('日志查询', r.status === 200 && Array.isArray(r.body.items), JSON.stringify(r.body).slice(0, 200))
  check('日志有内容', r.body.items?.length > 0)

  console.log('\n结果:', failed ? 'FAIL' : 'ALL_OK')
} catch (e) {
  console.error('测试异常:', e, '\n---server log---\n', log)
  failed = true
} finally {
  child.kill()
}
process.exit(failed ? 1 : 0)
