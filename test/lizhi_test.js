// 荔枝FM 插件测试 + /audio/proxy 通用音频代理端到端测试
// 段1 mock（不联网）：搜索聚合/付费过滤/分页链/章节映射/audio headers
// 段2 真实上游冒烟（低频串行，全程约 5 个请求）
// 段3 起一个独立端口的网关（独立 DATA_DIR + 独立 PLUGINS_DIR）：假上游验证 /audio/proxy
//     （自定义 UA 才能过、Range 206、HEAD、上游错误、白名单、鉴权、超时）+ 真实荔枝走 /audio/proxy 206
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import * as plugin from '../plugins/lizhi/index.js'
import { makeHost } from '../src/host.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const NODE = process.execPath
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugins', 'lizhi', 'manifest.json'), 'utf8'))

let failed = false
const check = (n, c, x) => { if (c) console.log('  ✓', n); else { console.log('  ✗', n, x ?? ''); failed = true } }
const sleep = ms => new Promise(r => setTimeout(r, ms))

// ---- mock host（不联网）：记录 url+opts，handler(url, opts) 返回结果 ----
function mockHost(handler) {
  const store = new Map()
  const calls = []
  return {
    calls,
    config: {},
    log: { info() {}, warn() {}, error() {} },
    sleep,
    cache: { get: k => store.get(k) ?? null, set: (k, v) => store.set(k, v), del: k => store.delete(k) },
    async getJson(url, opts = {}) { calls.push({ url, opts }); return handler(url, opts) },
    async request(url, opts = {}) { calls.push({ url, opts }); return handler(url, opts) },
  }
}

const voice = (o = {}) => ({
  voiceInfo: { voiceId: o.voiceId || '1001', name: o.name || '第1集', duration: o.duration ?? 100, createTime: o.ct ?? 1700000000, jockeyId: o.jockeyId || '9001', imageUrl: o.img || 'http://cdnimg101.gzlzfm.com/a.jpg' },
  voicePlayProperty: o.paid
    ? { playAccessProperty: { accessPermission: 4, accessType: 2 } }
    : (o.noUrl ? { playAccessProperty: { accessPermission: 2, accessType: 0 } } : { playAccessProperty: { accessPermission: 2, accessType: 0 }, trackUrl: o.url || `http://cdn5.lizhi.fm/audio/2024/01/01/${o.voiceId || '1001'}_hd.mp3` }),
  userInfo: { userId: o.jockeyId || '9001', name: o.jockeyName || '主播甲', photo: o.photo !== undefined ? o.photo : 'http://cdnimg101.gzlzfm.com/u.jpg' },
})

try {
  console.log('\n[A] mock：搜索（按主播聚合 / 付费过滤 / receiptData 链式翻页 / UA 头）')
  {
    const pages = {
      1: { code: 0, receiptData: 'RC1', data: [
        voice({ voiceId: '1001', jockeyId: '9001', jockeyName: '主播甲' }),
        voice({ voiceId: '1002', jockeyId: '9001', jockeyName: '主播甲' }),
        voice({ paid: true, voiceId: '1003', jockeyId: '9001' }), // 付费：过滤
        voice({ noUrl: true, voiceId: '1004', jockeyId: '9002' }), // 无 trackUrl：过滤
        voice({ paid: true, voiceId: '1005', jockeyId: '9002' }), // 整个主播只有付费 → 不成书
        voice({ voiceId: '1001', jockeyId: '9001' }), // 同页重复 → 去重
        voice({ voiceId: '2001', jockeyId: '9003', jockeyName: '主播丙', photo: '' }),
        { voiceInfo: { voiceId: 'bad' }, userInfo: { userId: 'notdigits' }, voicePlayProperty: { trackUrl: 'http://x' } }, // 非法 id
      ] },
      2: { code: 0, receiptData: 'RC2', data: [
        voice({ voiceId: '1001', jockeyId: '9001' }), // 与第 1 页重复
        voice({ voiceId: '1006', jockeyId: '9001' }),
        voice({ voiceId: '3001', jockeyId: '9004', jockeyName: '主播丁' }),
      ] },
    }
    const h = mockHost(u => {
      const m = /[?&]page=(\d+)/.exec(u)
      const rc = /[?&]receiptData=([^&]*)/.exec(u)?.[1] || ''
      const page = Number(m[1])
      if (page === 2 && rc !== 'RC1') return { code: 0, data: [], receiptData: '' } // 不带 rc 时上游不翻页（模拟真实行为）
      return pages[page] || { code: 0, data: [], receiptData: '' }
    })
    const r = await plugin.search('评书', 1, h)
    check('搜索第1页：按主播聚合只剩 2 本书', r.books.length === 2, JSON.stringify(r.books))
    const a = r.books.find(b => b.id === '9001')
    check('主播甲聚合 2 集（付费/重复被滤）', a && a.chaptersCount === 2, JSON.stringify(a))
    check('字段映射：title=narrator=主播名、cover 升 https、id 为字符串', a && a.title === '主播甲' && a.narrator === '主播甲' && a.cover === 'https://cdnimg101.gzlzfm.com/u.jpg' && typeof a.id === 'string', JSON.stringify(a))
    const c = r.books.find(b => b.id === '9003')
    check('cover 为空时用首条 voice imageUrl 兜底（也升 https）', c && c.cover === 'https://cdnimg101.gzlzfm.com/a.jpg', JSON.stringify(c))
    check('全是付费集的主播 9002 不成书', !r.books.some(b => b.id === '9002'))
    check('搜索请求显式带 okhttp UA 与 deviceId/keywords', h.calls[0].opts.headers['User-Agent'] === 'okhttp/4.10.0' && /deviceId=h5-/.test(h.calls[0].url) && /keywords=/.test(h.calls[0].url) && /page=1/.test(h.calls[0].url), h.calls[0].url)

    const before = h.calls.length
    const r2 = await plugin.search('评书', 2, h)
    check('第2页：复用第1页缓存的 receiptData，只打 1 次上游', h.calls.length - before === 1 && /receiptData=RC1/.test(h.calls[h.calls.length - 1].url), h.calls.slice(before).map(x => x.url).join(' | '))
    // 每页独立聚合（search 不知道跨页全集）：第2页 1001(与第1页重复)+1006 → 主播甲 2 集，主播丁 1 集；同页重复已去重
    check('第2页：同页去重后 主播甲=2（1001 重复只算1次）、主播丁=1，且列表不重复', r2.books.length === 2 && r2.books.find(b => b.id === '9001')?.chaptersCount === 2 && r2.books.find(b => b.id === '9004')?.chaptersCount === 1, JSON.stringify(r2.books))

    const beforeDeep = h.calls.length
    const rDeep = await plugin.search('评书', 11, h)
    check('page>MAX(10) 直接空结果且不打上游', rDeep.books.length === 0 && h.calls.length === beforeDeep)
    const rEmpty = await plugin.search('   ', 1, h)
    check('空关键词直接空结果且不打上游', rEmpty.books.length === 0 && h.calls.length === beforeDeep)
  }
  {
    const h = mockHost(() => ({ code: -1, msg: 'boom' }))
    let err = ''
    try { await plugin.search('x', 1, h) } catch (e) { err = e.message }
    check('code!=0 → 抛错带 msg', /code=-1/.test(err) && /boom/.test(err), err)
  }

  console.log('\n[B] mock：章节（过滤无 trackUrl / createTime 升序 / section 重编号 / id 无冒号 / 页数上限）')
  {
    const h = mockHost(u => {
      if (/pageNo=1&/.test(u)) return { code: 0, data: [
        voice({ voiceId: '1003', jockeyId: '9001', ct: 300, name: '第三集' }),
        voice({ paid: true, voiceId: '1009', jockeyId: '9001', ct: 200 }),
        voice({ voiceId: '1001', jockeyId: '9001', ct: 100, name: '第一集' }),
        voice({ noUrl: true, voiceId: '1008', jockeyId: '9001', ct: 150 }),
        voice({ voiceId: '1002', jockeyId: '9001', ct: 200, name: '第二集' }),
        voice({ voiceId: '1001', jockeyId: '9001', ct: 100, name: '第一集' }), // 重复
      ] }
      return { code: 0, data: [] }
    })
    const r = await plugin.chapters('9001', h)
    check('过滤后 3 集，按 createTime 升序', r.chapters.map(x => x.title).join(',') === '第一集,第二集,第三集', JSON.stringify(r.chapters.map(x => x.title)))
    check('id 为 jockeyId|voiceId（不含冒号），section 重编号 1..3，free=true', r.chapters.map(x => x.id).join(',') === '9001|1001,9001|1002,9001|1003' && r.chapters.map(x => x.section).join(',') === '1,2,3' && r.chapters.every(x => x.free === true) && r.chapters.every(x => !x.id.includes(':')), JSON.stringify(r.chapters))
    check('章节请求带 pageSize=200 与 okhttp UA', /pageSize=200/.test(h.calls[0].url) && h.calls[0].opts.headers['User-Agent'] === 'okhttp/4.10.0', h.calls[0].url)
    check('total=过滤后数量', r.total === 3)
  }
  {
    // 满页继续翻：第 1 页返回 200 条、第 2 页 1 条 → 停
    const full = Array.from({ length: 200 }, (_, i) => voice({ voiceId: String(10000 + i), jockeyId: '9002', ct: 1000 + i }))
    const h = mockHost(u => /pageNo=1&/.test(u) ? { code: 0, data: full } : { code: 0, data: [voice({ voiceId: '99999', jockeyId: '9002', ct: 999 })] })
    const r = await plugin.chapters('9002', h)
    check('满页继续翻页：2 次请求、共 201 集、最旧(ct=999)排第 1', h.calls.length === 2 && r.chapters.length === 201 && r.chapters[0].id === '9002|99999', `calls=${h.calls.length} n=${r.chapters.length} first=${r.chapters[0]?.id}`)
  }
  {
    const h = mockHost(() => ({ code: 0, data: [voice({ paid: true, jockeyId: '9001' })] }))
    let err = ''
    try { await plugin.chapters('9001', h) } catch (e) { err = e.message }
    check('主播全付费 → 抛明确错误', /没有可免费播放的集/.test(err), err)
    let err2 = ''
    try { await plugin.chapters('abc', h) } catch (e) { err2 = e.message }
    check('非数字 bookId → 抛错', /应为数字/.test(err2), err2)
  }
  {
    const h = mockHost(() => ({ code: -1, msg: 'nope' }))
    let err = ''
    try { await plugin.chapters('9001', h) } catch (e) { err = e.message }
    check('章节 code!=0 → 抛错带 msg', /code=-1/.test(err) && /nope/.test(err), err)
  }
  {
    // 页数上限：每页都满 200 条不同的 voice，共 20 页后截断（内部节流 250ms/次 → 约 5s）
    let counter = 0
    const h = mockHost(() => ({ code: 0, data: Array.from({ length: 200 }, () => voice({ voiceId: String(500000 + counter++), jockeyId: '9003', ct: 1000 + counter })) }))
    const r = await plugin.chapters('9003', h)
    check('页数上限 20 页后截断且不无限翻', h.calls.length === 20 && r.chapters.length === 4000, `calls=${h.calls.length} n=${r.chapters.length}`)
  }

  console.log('\n[C] mock：取链（voice/info + 预检 / 付费拒绝 / headers / 缓存）')
  {
    const TRACK = 'http://cdn5.lizhi.fm/audio/2024/01/01/1001_hd.mp3'
    const h = mockHost((u, opts) => {
      if (u.includes('/voice/info/')) return { code: 0, data: { userVoice: { voiceInfo: { voiceId: '1001' }, voicePlayProperty: { playAccessProperty: { accessPermission: 2, accessType: 0 }, trackUrl: TRACK } }, voiceIds: [] } }
      return { status: 206, headers: { 'content-range': 'bytes 0-1023/100' }, buffer: Buffer.alloc(0) }
    })
    const r = await plugin.audio('9001|1001', h)
    check('返回 https trackUrl', r.url === 'https://cdn5.lizhi.fm/audio/2024/01/01/1001_hd.mp3', r.url)
    check('返回 headers 带 okhttp UA 且标记 proxy:true', r.headers['User-Agent'] === 'okhttp/4.10.0' && r.proxy === true, JSON.stringify(r))
    check('返回 expiresAt', typeof r.expiresAt === 'number' && r.expiresAt > Date.now())
    check('voice/info 请求带 okhttp UA', h.calls[0].url.includes('/voice/info/1001') && h.calls[0].opts.headers['User-Agent'] === 'okhttp/4.10.0')
    const pre = h.calls[1]
    check('预检用 Range 0-1023 + okhttp UA', pre && pre.url.startsWith('https://cdn5.lizhi.fm/') && pre.opts.headers.Range === 'bytes=0-1023' && pre.opts.headers['User-Agent'] === 'okhttp/4.10.0', JSON.stringify(pre?.opts))
    const before = h.calls.length
    const r2 = await plugin.audio('9001|1001', h)
    check('二次命中缓存不再打上游', r2.url === r.url && h.calls.length === before)
  }
  {
    const h = mockHost(u => u.includes('/voice/info/')
      ? { code: 0, data: { userVoice: { voicePlayProperty: { playAccessProperty: { accessPermission: 4, accessType: 2 } } }, payProperty: { price: 10 } } }
      : { status: 200 })
    let err = ''
    try { await plugin.audio('9001|1003', h) } catch (e) { err = e.message }
    check('付费集（accessPermission=4 / 无 trackUrl）→ 抛错带原因', /付费\/会员内容/.test(err) && /accessPermission=4/.test(err) && /price=10/.test(err), err)
  }
  {
    const TRACK = 'http://cdn5.lizhi.fm/audio/2024/01/01/1002_hd.mp3'
    const h = mockHost(u => u.includes('/voice/info/')
      ? { code: 0, data: { userVoice: { voicePlayProperty: { playAccessProperty: { accessPermission: 2, accessType: 0 }, trackUrl: TRACK } } } }
      : { status: 403, buffer: Buffer.from('<html>ERROR: ACCESS DENIED</html>') })
    let err = ''
    try { await plugin.audio('9001|1002', h) } catch (e) { err = e.message }
    check('预检 403 → 抛错（HTTP 403）且不落缓存', /HTTP 403/.test(err), err)
    let again = 0
    try { await plugin.audio('9001|1002', h) } catch { again++ }
    check('失败不缓存：第二次仍会打上游（含预检共 4 次调用）', again === 1 && h.calls.length === 4, 'calls=' + h.calls.length)
  }
  {
    const h = mockHost(() => ({ code: -1, msg: '没有找到声音信息' }))
    let err = ''
    try { await plugin.audio('9001|1', h) } catch (e) { err = e.message }
    check('voice/info code!=0 → 抛错带 msg', /没有找到声音信息/.test(err), err)
    let err2 = ''
    try { await plugin.audio('bad', h) } catch (e) { err2 = e.message }
    check('章节 id 非法 → 抛错', /格式错误/.test(err2), err2)
  }

  console.log('\n[D] 真实上游冒烟（低频串行，约 5 个请求）')
  const realHost = makeHost(manifest.id, manifest, { config: {} })
  const SMALL_JOCKEY = '5124873190003311788' // 28 集的小主播（唐诗关键词搜到），一页到底
  {
    const r = await plugin.search('评书', 1, realHost)
    check('真实搜索：有结果且按主播聚合（每本 id 为数字主播 id）', r.books.length > 0 && r.books.every(b => /^\d+$/.test(b.id) && b.title) && r.total === r.books.length, JSON.stringify(r.books.slice(0, 2)).slice(0, 260))
  }
  {
    const r = await plugin.chapters(SMALL_JOCKEY, realHost)
    check('真实章节：小主播 28 集全部拿到、id 形如 jockey|voice 且不含冒号', r.chapters.length === 28 && r.chapters.every(c => /^\d+\|\d+$/.test(c.id) && !c.id.includes(':')) && r.chapters[0].section === 1, `n=${r.chapters.length} first=${r.chapters[0]?.id}`)
  }
  const sampleChapter = '5124873190003311788|3251355976031894022'
  let sampleAudio = null
  {
    const r = await plugin.audio(sampleChapter, realHost)
    sampleAudio = r
    check('真实取链：返回 https://cdn5.lizhi.fm/..._hd.mp3 + okhttp UA 头 + proxy:true', /^https:\/\/cdn5\.lizhi\.fm\//.test(r.url) && r.headers['User-Agent'] === 'okhttp/4.10.0' && r.proxy === true, JSON.stringify(r).slice(0, 200))
  }
  {
    // 付费样本：来自此前实测（accessPermission=4 无 trackUrl）
    let err = ''
    try { await plugin.audio('4764920|5131527599954190342', realHost) } catch (e) { err = e.message }
    check('真实付费集 → 抛错拒绝', /付费\/会员内容/.test(err), err)
  }

  console.log('\n[E] /audio/proxy 端到端（独立端口 + 独立 DATA_DIR + 独立 PLUGINS_DIR，假上游 + 真实荔枝）')
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'zt-lizhi-test-'))
  const PLUGINS_DIR = path.join(TMP, 'plugins')
  const DATA_DIR = path.join(TMP, 'data')
  fs.mkdirSync(path.join(PLUGINS_DIR, 'fakeua'), { recursive: true })
  fs.mkdirSync(DATA_DIR, { recursive: true })
  // 复制真实 lizhi 插件到临时插件目录（不动仓库 plugins/）
  fs.cpSync(path.join(ROOT, 'plugins', 'lizhi'), path.join(PLUGINS_DIR, 'lizhi'), { recursive: true })

  // 假上游：/ok.mp3 只认 okhttp UA；支持 Range / HEAD；/err 503；/slow 挂起；/big 12MB 慢速流（验证不整包缓冲）
  const UP_PORT = 19661
  const G_PAYLOAD = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(4095, 7)]) // 4098 字节
  const BIG_TOTAL = 12 * 1024 * 1024 // 12MB > host.js 的 8MB 上限，验证代理不走 host.request 缓冲
  const bigChunk = Buffer.alloc(1024 * 1024, 0x5a)
  let bigUpstreamFinished = false
  let upHits = 0
  const upLog = []
  const upstream = http.createServer((req, res) => {
    upHits++
    upLog.push({ url: req.url, ua: req.headers['user-agent'], range: req.headers.range, method: req.method })
    if (req.url.startsWith('/big')) {
      if (req.headers['user-agent'] !== 'okhttp/4.10.0') { res.writeHead(403); return res.end() }
      bigUpstreamFinished = false
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': BIG_TOTAL, 'Accept-Ranges': 'bytes' })
      if (req.method === 'HEAD') return res.end()
      let sent = 0
      const timer = setInterval(() => {
        if (sent >= BIG_TOTAL) { clearInterval(timer); bigUpstreamFinished = true; return res.end() }
        res.write(bigChunk); sent += bigChunk.length
      }, 15)
      res.on('close', () => clearInterval(timer))
      return
    }
    if (req.url.startsWith('/ok.mp3')) {
      if (req.headers['user-agent'] !== 'okhttp/4.10.0') { res.writeHead(403, { 'Content-Type': 'text/html' }); return res.end('<html>ERROR: ACCESS DENIED</html>') }
      const total = G_PAYLOAD.length
      const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '')
      const base = { 'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'bytes' }
      if (m) {
        let start = m[1] === '' ? 0 : Number(m[1]); let end = m[2] === '' ? total - 1 : Math.min(Number(m[2]), total - 1)
        const slice = G_PAYLOAD.subarray(start, end + 1)
        res.writeHead(206, { ...base, 'Content-Range': `bytes ${start}-${end}/${total}`, 'Content-Length': slice.length })
        return res.end(req.method === 'HEAD' ? undefined : slice)
      }
      res.writeHead(200, { ...base, 'Content-Length': total })
      return res.end(req.method === 'HEAD' ? undefined : G_PAYLOAD)
    }
    if (req.url.startsWith('/err')) { res.writeHead(503, { 'Content-Type': 'text/html' }); return res.end('<html>upstream down</html>') }
    if (req.url.startsWith('/slow')) { return /* 永不响应，等超时 */ }
    res.writeHead(404); res.end()
  })
  await new Promise(r => upstream.listen(UP_PORT, '127.0.0.1', r))

  // 假插件：manifest 白名单只放 127.0.0.1；audio() 按 chapterId 分支
  fs.writeFileSync(path.join(PLUGINS_DIR, 'fakeua', 'manifest.json'), JSON.stringify({
    id: 'fakeua', name: '假上游', version: '1.0.0', capabilities: ['search', 'chapters', 'audio'],
    permissions: { network: ['127.0.0.1'] },
  }))
  fs.writeFileSync(path.join(PLUGINS_DIR, 'fakeua', 'index.js'), `
const BASE = 'http://127.0.0.1:${UP_PORT}'
export async function search() { return { books: [], total: 0 } }
export async function chapters() { return { chapters: [], total: 0 } }
export async function audio(chapterId) {
  const id = String(chapterId)
  if (id === 'ok') return { url: BASE + '/ok.mp3', headers: { 'User-Agent': 'okhttp/4.10.0' }, proxy: true, expiresAt: Date.now() + 3600000 }
  if (id === 'plain') return { url: BASE + '/ok.mp3', headers: { 'User-Agent': 'okhttp/4.10.0' } } // 不带 proxy 标记：/audio 无 proxyUrl，但 /audio/proxy 仍可用
  if (id === 'deny') return { url: BASE + '/ok.mp3', headers: { 'User-Agent': 'Mozilla/5.0' } }
  if (id === 'err') return { url: BASE + '/err', headers: {} }
  if (id === 'slow') return { url: BASE + '/slow', headers: {} }
  if (id === 'outside') return { url: 'http://evil.example.com/a.mp3', headers: {} }
  if (id === 'big') return { url: BASE + '/big', headers: { 'User-Agent': 'okhttp/4.10.0' } }
  throw new Error('unknown chapter ' + id)
}
`)

  const PORT = 19890
  const BASE = 'http://127.0.0.1:' + PORT
  const USER = 'admin', PASS = 'testpass'
  const salt = crypto.randomBytes(16)
  const HASH = 'scrypt$' + salt.toString('hex') + '$' + crypto.scryptSync(PASS, salt, 32).toString('hex')
  const AUTH = 'Basic ' + Buffer.from(USER + ':' + PASS).toString('base64')
  const child = spawn(NODE, [path.join(ROOT, 'src', 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', ADMIN_USER: USER, ADMIN_PASS_HASH: HASH, DATA_DIR, PLUGINS_DIR, AUDIO_PROXY_TIMEOUT_MS: '800' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  child.stdout.on('data', d => { log += d })
  child.stderr.on('data', d => { log += d })
  for (let i = 0; i < 60; i++) { try { if ((await fetch(BASE + '/healthz')).ok) break } catch {} await sleep(150) }
  try {
    // /healthz 列出 lizhi 与 fakeua（临时插件目录生效）
    const hz = await (await fetch(BASE + '/healthz')).json()
    check('独立插件目录加载了 lizhi 与 fakeua', hz.plugins?.includes('lizhi') && hz.plugins?.includes('fakeua'), JSON.stringify(hz))

    // 未鉴权 401
    let r = await fetch(BASE + '/audio/proxy?chapter_id=fakeua:ok')
    check('/audio/proxy 未鉴权 401', r.status === 401, String(r.status))

    // /audio 返回 url+headers+proxyUrl（fakeua:ok）
    r = await fetch(BASE + '/audio?chapter_id=' + encodeURIComponent('fakeua:ok'), { headers: { Authorization: AUTH } })
    let j = await r.json()
    check('/audio 对 proxy 插件附带 proxyUrl 与 headers', r.status === 200 && /^\/audio\/proxy\?chapter_id=fakeua(%3A|:)ok/.test(j.proxyUrl || '') && j.headers['User-Agent'] === 'okhttp/4.10.0', JSON.stringify(j))
    // 非 proxy 插件（plain）：/audio 不带 proxyUrl（保持旧行为）
    r = await fetch(BASE + '/audio?chapter_id=' + encodeURIComponent('fakeua:plain'), { headers: { Authorization: AUTH } })
    j = await r.json()
    check('/audio 对非 proxy 插件不附带 proxyUrl（兼容旧行为）', r.status === 200 && j.url === `http://127.0.0.1:${UP_PORT}/ok.mp3` && !('proxyUrl' in j), JSON.stringify(j))

    // /audio/proxy Range → 206 透传 Content-Range/Content-Type/Accept-Ranges，且上游收到 okhttp UA + Range
    r = await fetch(BASE + '/audio/proxy?chapter_id=' + encodeURIComponent('fakeua:ok'), { headers: { Authorization: AUTH, Range: 'bytes=10-109' } })
    let buf = Buffer.from(await r.arrayBuffer())
    check('/audio/proxy Range → 206 + Content-Range/Content-Type/Accept-Ranges', r.status === 206 && r.headers.get('content-type') === 'audio/mpeg' && r.headers.get('content-range') === 'bytes 10-109/4098' && r.headers.get('accept-ranges') === 'bytes' && r.headers.get('content-length') === '100' && buf.length === 100, `${r.status} ${r.headers.get('content-range')} ${buf.length}`)
    const last = upLog[upLog.length - 1]
    check('上游收到插件的 okhttp UA 与透传的 Range', last.ua === 'okhttp/4.10.0' && last.range === 'bytes=10-109', JSON.stringify(last))

    // 无 Range 全量 GET → 200 完整体
    r = await fetch(BASE + '/audio/proxy?chapter_id=' + encodeURIComponent('fakeua:ok'), { headers: { Authorization: AUTH } })
    buf = Buffer.from(await r.arrayBuffer())
    check('/audio/proxy 全量 GET → 200 + 完整 4098 字节', r.status === 200 && r.headers.get('content-length') === '4098' && buf.length === 4098 && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33, `${r.status} ${buf.length}`)

    // HEAD → 200 无正文但有 Content-Length
    r = await fetch(BASE + '/audio/proxy?chapter_id=' + encodeURIComponent('fakeua:ok'), { method: 'HEAD', headers: { Authorization: AUTH } })
    buf = Buffer.from(await r.arrayBuffer())
    check('/audio/proxy HEAD → 200 + Content-Length、无正文', r.status === 200 && r.headers.get('content-type') === 'audio/mpeg' && r.headers.get('content-length') === '4098' && buf.length === 0, `${r.status} ${r.headers.get('content-length')} len=${buf.length}`)

    // plain（无 proxy 标记）也照样能走 /audio/proxy
    r = await fetch(BASE + '/audio/proxy?chapter_id=' + encodeURIComponent('fakeua:plain'), { headers: { Authorization: AUTH, Range: 'bytes=0-9' } })
    check('/audio/proxy 不依赖 proxy 标记（plain 也能代理）', r.status === 206 && r.headers.get('content-length') === '10', String(r.status))

    // 上游拒绝（插件给的 UA 不对 → 假上游 403）→ 网关返回明确 JSON 502 + upstreamStatus
    const beforeDeny = upHits
    r = await fetch(BASE + '/audio/proxy?chapter_id=' + encodeURIComponent('fakeua:deny'), { headers: { Authorization: AUTH } })
    j = await r.json()
    check('上游 403 → 502 JSON（upstreamStatus=403、不原样透传上游 HTML）', r.status === 502 && j.upstreamStatus === 403 && /上游音频返回 HTTP 403/.test(j.error) && upHits === beforeDeny + 1, JSON.stringify(j))

    // 上游 503 → 502 JSON
    r = await fetch(BASE + '/audio/proxy?chapter_id=' + encodeURIComponent('fakeua:err'), { headers: { Authorization: AUTH } })
    j = await r.json()
    check('上游 503 → 502 JSON', r.status === 502 && j.upstreamStatus === 503, JSON.stringify(j))

    // 域名不在插件白名单 → 403（防 SSRF/开放代理）
    r = await fetch(BASE + '/audio/proxy?chapter_id=' + encodeURIComponent('fakeua:outside'), { headers: { Authorization: AUTH } })
    j = await r.json()
    check('上游域名不在 manifest 白名单 → 403', r.status === 403 && /白名单/.test(j.error), JSON.stringify(j))

    // 插件抛错 → 502 JSON
    r = await fetch(BASE + '/audio/proxy?chapter_id=' + encodeURIComponent('fakeua:nosuch'), { headers: { Authorization: AUTH } })
    j = await r.json()
    check('插件 audio() 抛错 → 502 JSON 带错因', r.status === 502 && /unknown chapter/.test(j.error), JSON.stringify(j))

    // 未知 source / 缺参 / 方法
    r = await fetch(BASE + '/audio/proxy?chapter_id=' + encodeURIComponent('nosuchsrc:x'), { headers: { Authorization: AUTH } })
    check('未知 source → 404', r.status === 404)
    r = await fetch(BASE + '/audio/proxy', { headers: { Authorization: AUTH } })
    check('缺 chapter_id → 400', r.status === 400)
    r = await fetch(BASE + '/audio/proxy?chapter_id=' + encodeURIComponent('fakeua:ok'), { method: 'POST', headers: { Authorization: AUTH } })
    check('POST → 405', r.status === 405)

    // 上游挂起 → 超时 504 JSON（AUDIO_PROXY_TIMEOUT_MS=800）
    r = await fetch(BASE + '/audio/proxy?chapter_id=' + encodeURIComponent('fakeua:slow'), { headers: { Authorization: AUTH } })
    j = await r.json()
    check('上游超时 → 504 JSON', r.status === 504 && /超时/.test(j.error), `${r.status} ${JSON.stringify(j)}`)

    // 大文件流式（12MB > 8MB host 上限）：收到首块时上游仍没写完 → 是边收边发，不整包缓冲
    const t0Big = Date.now()
    r = await fetch(BASE + '/audio/proxy?chapter_id=' + encodeURIComponent('fakeua:big'), { headers: { Authorization: AUTH } })
    let firstChunkAt = 0, got = 0, upDoneAtFirstChunk = true
    for await (const c of r.body) { if (!firstChunkAt) { firstChunkAt = Date.now() - t0Big; upDoneAtFirstChunk = bigUpstreamFinished } got += c.length }
    const bigMs = Date.now() - t0Big
    check('/audio/proxy 12MB 流式：200 + Content-Length=12MB + 全部收到', r.status === 200 && r.headers.get('content-length') === String(BIG_TOTAL) && got === BIG_TOTAL, `${r.status} ${r.headers.get('content-length')} got=${got}`)
    check('/audio/proxy 首块到达时上游仍在写（流式转发，非整包缓冲）', firstChunkAt > 0 && firstChunkAt < bigMs / 2 && upDoneAtFirstChunk === false, `first=${firstChunkAt}ms total=${bigMs}ms upstreamDoneAtFirst=${upDoneAtFirstChunk}`)

    console.log('\n[F] 真实荔枝走 /audio/proxy 端到端（约 3 个 CDN 请求）')
    // /audio 拿 proxyUrl（voice/info + 预检，2 个上游请求；插件缓存 10 分钟）
    r = await fetch(BASE + '/audio?chapter_id=' + encodeURIComponent('lizhi:' + sampleChapter), { headers: { Authorization: AUTH } })
    j = await r.json()
    check('/audio(lizhi) 返回 https trackUrl + okhttp headers + proxyUrl', r.status === 200 && /^https:\/\/cdn5\.lizhi\.fm\//.test(j.url || '') && j.headers?.['User-Agent'] === 'okhttp/4.10.0' && typeof j.proxyUrl === 'string' && j.proxyUrl.includes('/audio/proxy?chapter_id='), JSON.stringify(j).slice(0, 240))
    // 按 proxyUrl 播放（Range 206）
    r = await fetch(BASE + j.proxyUrl, { headers: { Authorization: AUTH, Range: 'bytes=0-1023' } })
    buf = Buffer.from(await r.arrayBuffer())
    check('真实 /audio/proxy Range → 206 audio/mpeg，前 3 字节 ID3', r.status === 206 && /^audio\/mpeg/.test(r.headers.get('content-type') || '') && /^bytes 0-1023\/\d+$/.test(r.headers.get('content-range') || '') && buf.length === 1024 && buf.subarray(0, 3).toString('latin1') === 'ID3', `${r.status} ${r.headers.get('content-type')} ${r.headers.get('content-range')} len=${buf.length}`)
    // HEAD
    r = await fetch(BASE + j.proxyUrl, { method: 'HEAD', headers: { Authorization: AUTH } })
    check('真实 /audio/proxy HEAD → 200 + Content-Length 有值', r.status === 200 && Number(r.headers.get('content-length') || 0) > 1000000, `${r.status} ${r.headers.get('content-length')}`)
  } catch (e) {
    console.error('E2E 异常', e)
    failed = true
  } finally {
    child.kill()
    upstream.close()
    await sleep(200)
    try { fs.rmSync(TMP, { recursive: true, force: true }) } catch {}
    if (failed) console.log('--- server log ---\n' + log.slice(-1200))
  }

  console.log('\n结果:', failed ? 'FAILED' : 'ALL_OK')
} catch (e) {
  console.error('测试异常', e); failed = true
}
process.exit(failed ? 1 : 0)
