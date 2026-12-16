// 三期运维控制台测试：SSE 实时流 / before 翻页 / 设置读写 / 新页面静态托管
import { spawn } from 'node:child_process'
import http from 'node:http'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const PORT = 19851
const AUTH = 'Basic ' + Buffer.from('admin:test123').toString('base64')

// 独立目录：与 api_test 共用 .test-run 时，api_test 写入的 users.json 会让明文密码配置失效（SSE 401）
process.env.DATA_DIR = path.join(ROOT, 'data', '.test-ops')
fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true })
process.env.ADMIN_USER = 'admin'
process.env.ADMIN_PASS_HASH = '' // 明文密码 test123
process.env.PORT = String(PORT)
process.env.HOST = '127.0.0.1'

let pass = 0, fail = 0
function ok(name, cond) {
  if (cond) { pass++; console.log('  ✓ ' + name) }
  else { fail++; console.log('  ✗ ' + name) }
}

function req(pathname, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, path: pathname, method, headers }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(chunks), text: Buffer.concat(chunks).toString('utf8') }))
    })
    r.on('error', reject)
    if (body) r.write(body)
    r.end()
  })
}

const server = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] })
server.stdout.on('data', d => process.stdout.write('[srv] ' + d))
server.stderr.on('data', d => process.stdout.write('[err] ' + d))

await new Promise(r => {
  const t = setInterval(async () => {
    try { await req('/healthz'); clearInterval(t); r() } catch {}
  }, 300)
  setTimeout(() => { clearInterval(t); r() }, 10000)
})

try {
  console.log('[1] SSE 实时日志流')
  {
    // 先连 SSE，再打一条日志，看能否收到
    const chunks = []
    const httpReq = http.get({ host: '127.0.0.1', port: PORT, path: '/api/logs/stream', headers: { Authorization: AUTH } }, res => {
      ok('SSE 连接 200 且 content-type 正确', res.statusCode === 200 && (res.headers['content-type'] || '').includes('text/event-stream'))
      res.on('data', c => chunks.push(c))
    })
    await new Promise(r => setTimeout(r, 800))
    await req('/healthz') // 触发不了 console，直接看启动日志是否推送——SSE 只推新日志，此处推一条
    // 通过管理接口 reload 制造一条日志
    await req('/api/plugins/lrts/reload', { method: 'POST', headers: { Authorization: AUTH } })
    await new Promise(r => setTimeout(r, 1200))
    const text = chunks.join('')
    ok('SSE 收到实时日志(data: 行)', text.includes('data: {'))
    httpReq.destroy()
  }

  console.log('[2] /api/logs before 翻页')
  {
    const r1 = await req('/api/logs?limit=5', { headers: { Authorization: AUTH } })
    const d1 = JSON.parse(r1.text)
    ok('日志查询返回 items', Array.isArray(d1.items) && d1.items.length > 0)
    ok('nextCursor 返回', typeof d1.nextCursor === 'number' && d1.nextCursor > 0)
    if (d1.items.length >= 2) {
      const r2 = await req('/api/logs?limit=5&before=' + d1.prevCursor, { headers: { Authorization: AUTH } })
      const d2 = JSON.parse(r2.text)
      ok('before 返回更早日志', d2.items.every(x => x.seq < d1.prevCursor))
      ok('before 与首页无重叠', !d2.items.some(x => d1.items.some(y => y.seq === x.seq)))
    }
  }

  console.log('[3] 设置读写')
  {
    const w = await req('/api/settings', {
      method: 'PUT', headers: { Authorization: AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify({ values: { playback: { autoNext: false, defaultRate: 1.5 } } }),
    })
    const wd = JSON.parse(w.text)
    ok('PUT settings 200', w.status === 200)
    ok('autoNext 已写入', wd.settings?.playback?.autoNext === false)
    ok('defaultRate 已写入', wd.settings?.playback?.defaultRate === 1.5)
    const g = await req('/api/settings', { headers: { Authorization: AUTH } })
    const gd = JSON.parse(g.text)
    ok('GET 读回一致', gd.settings?.playback?.defaultRate === 1.5)
  }

  console.log('[4] SSE 订阅上限')
  {
    // 占满 20 个订阅后第 21 个应 429
    const conns = []
    for (let i = 0; i < 20; i++) {
      conns.push(http.get({ host: '127.0.0.1', port: PORT, path: '/api/logs/stream', headers: { Authorization: AUTH } }))
    }
    await new Promise(r => setTimeout(r, 500))
    const r = await req('/api/logs/stream', { headers: { Authorization: AUTH } })
    ok('第 21 个订阅返回 429', r.status === 429)
    for (const c of conns) c.destroy()
  }

  console.log('[5] 新页面静态托管')
  {
    const r = await req('/admin/logs')
    ok('/admin/logs SPA fallback 200', r.status === 200 && r.text.includes('<div id="app"'))
    const r2 = await req('/admin/api')
    ok('/admin/api fallback 200', r2.status === 200)
    const r3 = await req('/admin/settings')
    ok('/admin/settings fallback 200', r3.status === 200)
  }

  console.log(`\n结果: ${fail === 0 ? 'ALL_OK' : 'FAILED'}` + `  pass=${pass} fail=${fail}`)
} finally {
  server.kill()
  process.exit(fail === 0 ? 0 : 1)
}
