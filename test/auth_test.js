// 认证自测：无密码/错密码 401，对密码 200，healthz 免认证
import { spawn } from 'node:child_process'

const NODE = process.execPath
const PORT = 9601
const base = `http://127.0.0.1:${PORT}`
const PASS_HASH = 'scrypt$088717c216352b29b4c6ce2536638c63$80b0aeec919b4752f61f735bc2210bd5eb62f0eb5e9aea207adeca38d5e070f2'

const child = spawn(NODE, ['src/server.js'], {
  cwd: 'E:/AI/lx-music/audiobook-gateway',
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', ADMIN_USER: 'admin', ADMIN_PASS_HASH: PASS_HASH },
  stdio: ['ignore', 'pipe', 'pipe'],
})
child.stdout.on('data', d => process.stdout.write('[gw] ' + d))
child.stderr.on('data', d => process.stderr.write('[gw-err] ' + d))

const wait = ms => new Promise(r => setTimeout(r, ms))
function basic(u, p) { return 'Basic ' + Buffer.from(`${u}:${p}`).toString('base64') }
async function hit(path, headers = {}) {
  const res = await fetch(base + path, { headers })
  return { status: res.status, body: (await res.text()).slice(0, 80) }
}

await wait(1000)
try {
  console.log('healthz(免认证):', JSON.stringify(await hit('/healthz')))
  console.log('sources(无密码):', JSON.stringify(await hit('/sources')))
  console.log('sources(错密码):', JSON.stringify(await hit('/sources', { Authorization: basic('admin', 'wrong') })))
  console.log('sources(错用户):', JSON.stringify(await hit('/sources', { Authorization: basic('hacker', 'test1234') })))
  console.log('sources(对密码):', JSON.stringify(await hit('/sources', { Authorization: basic('admin', 'test1234') })))
} catch (e) { console.error('ERR', e.message) }
finally { child.kill('SIGTERM'); await wait(300) }
