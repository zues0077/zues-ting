// /cover 封面代理测试：白名单、协议校验、缓存命中、非图片上游视为失败（不出外网）
import { spawn } from 'node:child_process'
import http from 'node:http'
import path from 'node:path'
import fs from 'node:fs'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const PORT = 19640
const DATA_DIR = path.join(ROOT, 'data', '.test-cover')
fs.rmSync(DATA_DIR, { recursive: true, force: true })
fs.mkdirSync(DATA_DIR, { recursive: true })

// 本地假上游：/ok.png 返回 PNG；/heic.jpg 返回假 HEIC（magic ftypheic）；/text 返回文本
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)])
const FAKE_HEIC = Buffer.concat([Buffer.from('\0\0\0\x20ftypheic', 'latin1'), Buffer.alloc(64, 1)])
let upstreamHits = 0
const upstream = http.createServer((req, res) => {
  upstreamHits++
  if (req.url.startsWith('/ok.png')) { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(PNG) }
  if (req.url.startsWith('/heic.heic')) { res.writeHead(200, { 'Content-Type': 'image/heic' }); return res.end(FAKE_HEIC) }
  if (req.url.startsWith('/text')) { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<html>not image</html>') }
  res.writeHead(404); res.end()
})
await new Promise(r => upstream.listen(19641, '127.0.0.1', r))

// 用环境变量把测试上游域名加入白名单（仅测试期）
const child = spawn(process.execPath, ['src/server.js'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR, COVER_EXTRA_HOSTS: '127.0.0.1' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let log = ''
child.stdout.on('data', d => { log += d })
child.stderr.on('data', d => { log += d })
const base = 'http://127.0.0.1:' + PORT
const wait = ms => new Promise(r => setTimeout(r, ms))
for (let i = 0; i < 60; i++) { try { if ((await fetch(base + '/healthz')).ok) break } catch {} await wait(150) }

let failed = false
function check(name, cond, extra) {
  if (cond) console.log('  ✓', name)
  else { console.log('  ✗', name, extra ?? ''); failed = true }
}
try {
  let r = await fetch(base + '/cover?u=' + encodeURIComponent('http://127.0.0.1:19641/ok.png?sig=a'))
  let bodyPeek = r.status === 200 ? '' : await r.text()
  check('白名单图片透传 200 image/png', r.status === 200 && r.headers.get('content-type') === 'image/png', `${r.status} ${bodyPeek}`)
  r = null
  const hits1 = upstreamHits
  // 同 host+path，不同签名 query → 应命中磁盘/内存缓存，不再打上游
  r = await fetch(base + '/cover?u=' + encodeURIComponent('http://127.0.0.1:19641/ok.png?sig=b'))
  check('同路径换签名命中缓存', r.status === 200 && upstreamHits === hits1, `hits ${upstreamHits} vs ${hits1} status ${r.status}`)
  const cacheDir = path.join(DATA_DIR, '.cover-cache')
  check('缓存文件已落盘', fs.existsSync(cacheDir) && fs.readdirSync(cacheDir).some(f => f.endsWith('.bin')))

  r = await fetch(base + '/cover?u=' + encodeURIComponent('https://evil.example.com/a.jpg'))
  check('非白名单域名 403', r.status === 403)
  r = await fetch(base + '/cover?u=' + encodeURIComponent('ftp://127.0.0.1/x.png'))
  check('非 http(s) 协议 400', r.status === 400)
  r = await fetch(base + '/cover')
  check('缺 u 参数 400', r.status === 400)
  r = await fetch(base + '/cover?u=' + encodeURIComponent('http://127.0.0.1:19641/text'), { method: 'POST' })
  check('非 GET 方法 405', r.status === 405)
  r = await fetch(base + '/cover?u=' + encodeURIComponent('http://127.0.0.1:19641/text'))
  check('未知内容上游 502', r.status === 502)

  r = await fetch(base + '/cover?u=' + encodeURIComponent('http://127.0.0.1:19641/heic.heic'))
  check('假 HEIC 解码失败返回 502 不崩', r.status === 502)

  r = await fetch(base + '/cover?u=' + encodeURIComponent('https://p3-reading-sign.fqnovelpic.com/x.heic?sig=1'))
  check('番茄白名单域名放行（不 403）', r.status !== 403, String(r.status))
} catch (e) {
  console.error('ERR', e); failed = true
} finally {
  child.kill(); upstream.close()
  fs.rmSync(DATA_DIR, { recursive: true, force: true })
  await wait(200)
}
console.log(failed ? 'FAILED' : 'ALL_OK')
if (failed) console.log(log.slice(-800))
process.exit(failed ? 1 : 0)
