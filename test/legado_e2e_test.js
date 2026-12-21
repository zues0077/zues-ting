// 端到端：启动 server（含 legado 插件），走真实 HTTP /sources /search /chapters /audio
import { spawn } from 'node:child_process'
import path from 'node:path'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
const __dir = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dir, '..')
const PORT = 19888
const BASE = 'http://127.0.0.1:' + PORT
const USER = 'admin', PASS = 'testpass'
const salt = crypto.randomBytes(16)
const HASH = 'scrypt$' + salt.toString('hex') + '$' + crypto.scryptSync(PASS, salt, 32).toString('hex')
const AUTH = 'Basic ' + Buffer.from(USER + ':' + PASS).toString('base64')
const DATA = path.resolve(ROOT, 'data/.legado-e2e')
// 从隔离缓存复制一份已同步的源到 e2e DATA_DIR，避免测试依赖 hub 配置（不含真实 IP）
const seedSrc = path.resolve(ROOT, 'data/.legado-live/legado-sources.json')
try { fs.mkdirSync(DATA, { recursive: true }); if (fs.existsSync(seedSrc)) fs.copyFileSync(seedSrc, path.join(DATA, 'legado-sources.json')) } catch {}

const child = spawn(process.execPath, [path.join(ROOT, 'src/server.js')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', ADMIN_USER: USER, ADMIN_PASS_HASH: HASH, DATA_DIR: DATA, GITHUB_TOKEN: '' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let log = ''
child.stdout.on('data', d => log += d)
child.stderr.on('data', d => log += d)

async function waitUp() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(BASE + '/healthz')).ok) return } catch {}
    await new Promise(r => setTimeout(r, 200))
  }
  throw new Error('server 启动超时\n' + log)
}
async function req(p, opts = {}) {
  const headers = { ...(opts.headers || {}), Authorization: AUTH }
  if (opts.body && typeof opts.body !== 'string') { headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(opts.body) }
  const r = await fetch(BASE + p, { ...opts, headers })
  const txt = await r.text()
  let body; try { body = JSON.parse(txt) } catch { body = txt }
  return { status: r.status, body }
}

try {
  await waitUp()
  console.log('server up')
  let r = await req('/sources')
  console.log('/sources:', r.status, (r.body.sources || []).map(s => s.id).join(', '))
  if (!(r.body.sources || []).some(s => s.id === 'legado')) throw new Error('legado 插件未加载')

  console.log('\n/search source=legado q=评书 ...')
  r = await req('/search?source=legado&q=' + encodeURIComponent('评书') + '&page=1')
  console.log('/search:', r.status, 'books', r.body.books?.length, 'total', r.body.total, r.body.error || '')
  if (!r.body.books?.length) throw new Error('搜索无结果')
  const book = r.body.books.find(b => !b.title.includes('<em')) || r.body.books[0]
  console.log('book:', book.id, '|', book.title.replace(/<[^>]+>/g, ''))

  console.log('\n/chapters ...')
  r = await req('/chapters?book_id=' + encodeURIComponent(book.id))
  console.log('/chapters:', r.status, 'chapters', r.body.chapters?.length, r.body.error || '')
  if (!r.body.chapters?.length) throw new Error('无章节')
  const ch = r.body.chapters[0]

  console.log('\n/audio ...')
  r = await req('/audio?chapter_id=' + encodeURIComponent(ch.id))
  console.log('/audio:', r.status, 'url', (r.body.url || '').slice(0, 100), r.body.error || '')
  console.log('\n=== 端到端通过 ===')
} catch (e) {
  console.log('\n=== 失败 ===', e.message)
  console.log('server log tail:', log.slice(-1500))
  process.exitCode = 1
} finally {
  child.kill('SIGTERM')
}
