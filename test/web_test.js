// 验证 Web 管理页：启动网关 -> 抓首页 HTML -> 关闭
import { spawn } from 'node:child_process'
const NODE = process.execPath
const PORT = 9602
const child = spawn(NODE, ['src/server.js'], {
  cwd: 'E:/AI/lx-music/audiobook-gateway',
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
child.stdout.on('data', d => process.stdout.write('[gw] ' + d))
child.stderr.on('data', d => process.stderr.write('[gw-err] ' + d))
const wait = ms => new Promise(r => setTimeout(r, ms))
await wait(1000)
try {
  const res = await fetch(`http://127.0.0.1:${PORT}/`)
  const html = await res.text()
  console.log('首页 status:', res.status, '| Content-Type:', res.headers.get('content-type'))
  console.log('含标题:', html.includes('zues-'), '| 含插件区:', html.includes('在线书源插件'), '| 大小:', html.length)
} catch (e) { console.error('ERR', e.message) }
finally { child.kill('SIGTERM'); await wait(300) }
