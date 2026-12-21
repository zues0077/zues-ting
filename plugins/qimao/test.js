// 七猫插件三段链路低频实测（独立脚本，不进 npm test 以免每次都打外网）
// 运行：cd 项目根 && node plugins/qimao/test.js
// 低频串行：搜索 → 专辑详情 → 章节 → 取链 → Range 探测，每步间隔 >=800ms
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeHost } from '../../src/host.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'manifest.json'), 'utf8'))
const plugin = await import('./index.js')
const host = makeHost(manifest.id, manifest, { config: {} })
const KEYWORD = process.argv[2] || '白眉大侠'
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

let failed = false
const check = (name, cond, extra) => {
  if (cond) console.log('  ✓', name)
  else { console.log('  ✗', name, extra ?? ''); failed = true }
}

try {
  console.log('=== 七猫插件三段链路实测（关键词：' + KEYWORD + '）===\n')

  console.log('[1] search')
  const s = await plugin.search(KEYWORD, 1, host)
  console.log('  搜到音频书:', s.books.length, '首本:', JSON.stringify(s.books[0] || null))
  check('search 返回音频书', s.books.length > 0)
  check('字段齐全(id/title/audioType)', s.books[0] && s.books[0].id && s.books[0].title && s.books[0].audioType !== undefined)
  const book = s.books[0]
  if (!book) throw new Error('无书，终止')
  await sleep(900)

  console.log('\n[2] chapters（真人专辑）')
  const c = await plugin.chapters(book.id, host)
  console.log('  章节数:', c.chapters.length, '首章:', JSON.stringify(c.chapters[0] || null))
  check('chapters 返回章节', c.chapters.length > 0)
  check('章节 id 为 albumId|chapterId', c.chapters[0] && c.chapters[0].id.includes('|'))
  const ch = c.chapters[0]
  if (!ch) throw new Error('无章节，终止')
  await sleep(900)

  console.log('\n[3] audio 取链')
  const a = await plugin.audio(ch.id, host)
  console.log('  voice_url:', String(a.url).slice(0, 160))
  check('audio 返回 mp3 直链', /^https?:\/\//.test(a.url) && /\.mp3/.test(a.url))
  check('带 device header', a.headers && a.headers['qm-params'] && a.headers['sign'])

  console.log('\n[4] Range 探测音频直链（206 audio/mpeg）')
  await sleep(500)
  const res = await host.request(a.url, { headers: { ...(a.headers || {}), Range: 'bytes=0-1023' }, proxyUrl: '' })
  console.log('  HTTP', res.status, 'content-type:', res.headers['content-type'], 'content-range:', res.headers['content-range'])
  check('Range 返回 206', res.status === 206)
  check('audio/mpeg', /audio\/mpeg/.test(String(res.headers['content-type'] || '')))
  check('只取 1024 字节', res.buffer.length > 0 && res.buffer.length <= 1024, String(res.buffer.length))

  console.log('\n结果:', failed ? 'FAIL' : 'ALL_OK')
} catch (e) {
  console.error('\n测试异常:', e.message)
  failed = true
}

process.exit(failed ? 1 : 0)
