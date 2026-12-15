// 自测：启动网关子进程 -> 请求三接口 -> 关闭
import { spawn } from 'node:child_process'

const NODE = process.execPath
const PORT = 9599
const base = `http://127.0.0.1:${PORT}`

const child = spawn(NODE, ['src/server.js'], {
  cwd: 'E:/AI/lx-music/audiobook-gateway',
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
child.stdout.on('data', d => process.stdout.write('[gw] ' + d))
child.stderr.on('data', d => process.stderr.write('[gw-err] ' + d))

async function wait(ms) { return new Promise(r => setTimeout(r, ms)) }
async function get(path) {
  const res = await fetch(base + path)
  const txt = await res.text()
  let j; try { j = JSON.parse(txt) } catch { j = txt }
  return { status: res.status, json: j }
}

await wait(1200)
try {
  console.log('\n=== /healthz ===')
  console.log(JSON.stringify(await get('/healthz')))

  console.log('\n=== /search?q=白眉大侠&source=lrts ===')
  const s = await get('/search?source=lrts&q=' + encodeURIComponent('白眉大侠') + '&page=1')
  console.log('status:', s.status, 'total:', s.json.total, 'books:', s.json.books?.length)
  console.log('first book:', JSON.stringify(s.json.books?.[0]))
  const bookId = s.json.books?.[0]?.id

  if (bookId) {
    console.log('\n=== /chapters?book_id=' + bookId + ' ===')
    const c = await get('/chapters?book_id=' + encodeURIComponent(bookId))
    console.log('status:', c.status, 'total:', c.json.total, 'chapters:', c.json.chapters?.length)
    console.log('first chapter:', JSON.stringify(c.json.chapters?.[0]))
    const chapterId = c.json.chapters?.[0]?.id

    if (chapterId) {
      console.log('\n=== /audio?chapter_id=' + chapterId.slice(0, 40) + '... ===')
      const a = await get('/audio?chapter_id=' + encodeURIComponent(chapterId))
      console.log('status:', a.status)
      console.log('url:', a.json.url?.slice(0, 160))
      console.log('expiresAt:', a.json.expiresAt)
    }
  }
} catch (e) {
  console.error('TEST ERR', e.message)
} finally {
  child.kill('SIGTERM')
  await wait(300)
}
