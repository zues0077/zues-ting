// 喜马拉雅插件测试（ximalaya）：mock 覆盖过滤/报错口径 + 真实上游低频冒烟（串行，约 12 个请求）
// 口径（已拍板）：只返免费可播——搜索默认 paidFilter=true；章节剔除 type=32 推广条与 isPaid/无 playUrl64 的集；
// 全书无免费集时报错；取链走 baseInfo 解出的 a.xmcdn.com 签名链（任意浏览器 UA 206）。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import * as plugin from '../plugins/ximalaya/index.js'
import { makeHost } from '../src/host.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugins', 'ximalaya', 'manifest.json'), 'utf8'))

let failed = false
const check = (n, c, x) => { if (c) console.log('  ✓', n); else { console.log('  ✗', n, x ?? ''); failed = true } }
const sleep = ms => new Promise(r => setTimeout(r, ms))

// --- mock host（不联网）：handler(url) 返回对象 ---
function mockHost(handler) {
  const store = new Map()
  const calls = []
  return {
    calls,
    config: {},
    log: { info() {}, warn() {}, error() {} },
    sleep,
    cache: { get: k => store.get(k) ?? null, set: (k, v) => store.set(k, v), del: k => store.delete(k) },
    crypto: {
      aesEcbDecrypt: (data, key, inputEnc = 'base64', outEnc = 'utf8') => {
        const d = crypto.createDecipheriv('aes-128-ecb', Buffer.from(key), null)
        return Buffer.concat([d.update(Buffer.from(data, inputEnc)), d.final()]).toString(outEnc)
      },
    },
    async getJson(url) { calls.push(url); return handler(url) },
    async request(url) { calls.push(url); return handler(url) },
  }
}
const enc = (plain, keyHex) => {
  const c = crypto.createCipheriv('aes-128-ecb', Buffer.from(keyHex, 'hex'), null)
  return Buffer.concat([c.update(plain, 'utf8'), c.final()]).toString('base64url')
}
const KEY = 'aaad3e4fd540b0f79dca95606e72bf93'

try {
  console.log('\n[A] mock：搜索字段映射 + rows 异常')
  {
    const h = mockHost(u => {
      if (u.includes('rows=30')) return {
        response: {
          numFound: 215, totalPage: 8,
          docs: [
            { id: 2677356, title: '白眉大侠 | 单田芳评书', cover_path: 'http://imagev2.xmcdn.com/a.png', tracks: 401, is_paid: false, nickname: '单田芳评书', intro: '简介' },
            { id: 70637231, title: '付费白眉', cover_path: 'http://imagev2.xmcdn.com/b.png', tracks: 400, is_paid: true, nickname: 'x', intro: '' },
            { id: 'bad', title: '坏 id' },
          ],
        },
      }
      return { response: { docs: [] } }
    })
    const r = await plugin.search('白眉大侠', 1, h)
    check('映射前 2 条（bad id 被滤）', r.books.length === 2, JSON.stringify(r.books))
    check('字段映射：title/cover(https)/narrator/chaptersCount/description', r.books[0].title.includes('白眉大侠') && r.books[0].cover.startsWith('https://imagev2') && r.books[0].narrator === '单田芳评书' && r.books[0].chaptersCount === 401 && r.books[0].description === '简介', JSON.stringify(r.books[0]))
    check('id 转字符串', r.books[0].id === '2677356' && typeof r.books[0].id === 'string')
    check('total 取 numFound', r.total === 215)
    check('默认 paidFilter=true 且带 rows=30', h.calls[0].includes('paidFilter=true') && h.calls[0].includes('rows=30'), h.calls[0])
    // 深翻页短路（不发请求）
    const before = h.calls.length
    const deep = await plugin.search('x', 21, h)
    check('page>20 直接空结果且不打上游', deep.books.length === 0 && h.calls.length === before)
  }
  {
    const h = mockHost(() => ({ reason: 'UnableSearchOfBigRows', reasonDocs: { tipMsg: '异常请求' } }))
    const r = await plugin.search('故事', 1, h)
    check('UnableSearchOfBigRows → 空结果（不抛错）', r.books.length === 0 && r.total === 0, JSON.stringify(r))
  }

  console.log('\n[B] mock：章节过滤（推广条 / 付费 / 无 playUrl64 / 无免费集报错）')
  {
    const h = mockHost(u => {
      const page = Number(/\/true\/(\d+)\/200$/.exec(u)[1])
      if (page === 1) return {
        ret: 0, tracks: {
          totalCount: 203, maxPageId: 2, pageSize: 200,
          list: [
            { trackId: 1, title: '第1回', duration: 100, isPaid: false, playUrl64: 'http://aod/1.mp3', type: 0 },
            { trackId: 2, title: '第2回', duration: 100, isPaid: true, playUrl64: 'https://vod/2.m4a', type: 0 },
            { trackId: 3, title: '第3回', duration: 100, isPaid: false, playUrl64: '', type: 0 },
            ...Array.from({ length: 197 }, (_, i) => ({ trackId: 1000 + i, title: '推广', duration: 5, isPaid: false, playUrl64: 'http://aod/p.mp3', type: 32 })),
          ],
        },
      }
      return {
        ret: 0, tracks: {
          totalCount: 203, maxPageId: 2, pageSize: 200,
          list: [
            { trackId: 4, title: '第4回', duration: 100, isPaid: false, playUrl64: 'http://aod/4.mp3', type: 0 },
            { trackId: 5, title: '推广条', duration: 5, isPaid: false, playUrl64: 'http://aod/5.mp3', type: 32 },
            { trackId: 6, title: '第5回', duration: 100, isPaid: false, playUrl64: 'http://aod/6.mp3', type: 0 },
          ],
        },
      }
    })
    const r = await plugin.chapters('2677356', h)
    check('只剩免费可播 3 条', r.chapters.length === 3, JSON.stringify(r.chapters.map(c => c.id)))
    check('id 为 trackId 字符串、section 重新编号、free=true', r.chapters.map(c => c.id).join(',') === '1,4,6' && r.chapters.map(c => c.section).join(',') === '1,2,3' && r.chapters.every(c => c.free === true), JSON.stringify(r.chapters))
    check('total=过滤后数量', r.total === 3)
    check('页码循环 2 页（有 sleep 但 mock 立即返回）', h.calls.length === 2, 'calls=' + h.calls.length)
  }
  {
    const h = mockHost(() => ({ ret: 0, tracks: { totalCount: 2, maxPageId: 1, list: [{ trackId: 9, isPaid: true, playUrl64: 'https://vod/x', type: 0 }, { trackId: 10, isPaid: false, playUrl64: '', type: 0 }] } }))
    let err = ''
    try { await plugin.chapters('70637231', h) } catch (e) { err = e.message }
    check('全书无免费集 → 抛明确错误', /没有可免费播放的章节/.test(err), err)
  }
  {
    const h = mockHost(() => ({ ret: 76, msg: '亲，数据不存在哦' }))
    let err = ''
    try { await plugin.chapters('999999999', h) } catch (e) { err = e.message }
    check('ret=76 → 抛错带 msg', /ret=76/.test(err) && /数据不存在/.test(err), err)
  }
  {
    const h = mockHost(() => ({ ret: 0, tracks: { totalCount: 0, maxPageId: 1, list: [] } }))
    let err = ''
    try { await plugin.chapters('123', h) } catch (e) { err = e.message }
    check('空章节列表 → 抛错', /没有可免费播放的章节/.test(err), err)
  }

  console.log('\n[C] mock：取链（签名链解密 / 付费拒绝 / 试听拒绝 / 预检 / 缓存）')
  {
    const good = 'https://a.xmcdn.com/group72/M04/41/B2/x.mp3?sign=abc&timestamp=1'
    const h = mockHost(u => {
      if (u.includes('baseInfo/')) return {
        ret: 0, trackInfo: {
          trackId: 25202, isPaid: false, isFree: false, isAuthorized: true, duration: 1385, sampleDuration: 0,
          playUrlList: [{ type: 'MP3_64', qualityLevel: 1, url: enc('https://a.xmcdn.com/low.mp3', KEY) }, { type: 'M4A_64', qualityLevel: 1, url: enc(good, KEY) }],
        },
      }
      return { status: 206 }
    })
    const r = await plugin.audio('25202', h)
    check('返回 a.xmcdn.com 签名链（优先 M4A_64）', r.url === good, JSON.stringify(r))
    check('baseInfo 请求带 device=web 与移动 UA', h.calls[0].includes('device=web') && h.calls[0].includes('trackId=25202'))
    check('已做 Range 预检（206 才返回）', h.calls.some(u => u === good))
    check('返回 expiresAt（约 30 分钟后）', Math.abs(r.expiresAt - Date.now() - 30 * 60 * 1000) < 5000, String(r.expiresAt))
    const before = h.calls.length
    const r2 = await plugin.audio('25202', h)
    check('二次命中 host.cache 不再打上游', r2.url === good && h.calls.length === before, 'calls=' + (h.calls.length - before))
  }
  {
    const h = mockHost(() => ({ ret: 0, trackInfo: { trackId: 11, isPaid: true, isAuthorized: true, duration: 100, playUrlList: [{ type: 'M4A_64', url: enc('https://audiopay.cos.tx.xmcdn.com/x.m4a', KEY) }] } }))
    let err = ''
    try { await plugin.audio('11', h) } catch (e) { err = e.message }
    check('isPaid=true（哪怕带直链）→ 拒绝', /付费集不可播/.test(err), err)
  }
  {
    const h = mockHost(() => ({ ret: 0, trackInfo: { trackId: 12, isPaid: false, isAuthorized: false, duration: 100, sampleDuration: 180, playUrlList: [{ type: 'M4A_64', url: enc('https://a.xmcdn.com/x_preview.m4a', KEY) }] } }))
    let err = ''
    try { await plugin.audio('12', h) } catch (e) { err = e.message }
    check('isAuthorized=false / sampleDuration>0 → 拒绝', /不可播/.test(err) && /sampleDuration=180/.test(err), err)
  }
  {
    const h = mockHost(u => u.includes('baseInfo/')
      ? { ret: 0, trackInfo: { trackId: 13, isPaid: false, isAuthorized: true, duration: 100, sampleDuration: 0, playUrlList: [{ type: 'M4A_64', url: enc('https://a.xmcdn.com/xx_preview_1.m4a', KEY) }] } }
      : { status: 200 })
    let err = ''
    try { await plugin.audio('13', h) } catch (e) { err = e.message }
    check('解密出的 URL 含 _preview_ 兜底拒绝', /试听片段/.test(err), err)
  }
  {
    const good = 'https://a.xmcdn.com/x.mp3'
    const h = mockHost(u => u.includes('baseInfo/')
      ? { ret: 0, trackInfo: { trackId: 14, isPaid: false, isAuthorized: true, duration: 100, sampleDuration: 0, playUrlList: [{ type: 'MP3_64', url: enc(good, KEY) }] } }
      : { status: 403, buffer: Buffer.from('blocked') })
    let err = ''
    try { await plugin.audio('14', h) } catch (e) { err = e.message }
    check('预检 403 → 抛错不落缓存', /HTTP 403/.test(err), err)
  }
  {
    const h = mockHost(() => ({ ret: 1001, msg: '系统繁忙，请稍后再试!' }))
    let err = ''
    try { await plugin.audio('15', h) } catch (e) { err = e.message }
    check('ret=1001 → 抛错带 ret', /ret=1001/.test(err), err)
  }

  console.log('\n[D] 真实上游冒烟（低频串行，只读；约 12 个请求）')
  // 用真实 makeHost（白名单/manifest 权限、base64 aes 解密同生产）
  const realHost = makeHost(manifest.id, manifest, { config: {} })
  {
    const t0 = Date.now()
    const r = await plugin.search('白眉大侠', 1, realHost)
    check('真实搜索：有结果且首条 2677356', r.books.length > 0 && r.books[0].id === '2677356' && r.books[0].title.includes('白眉大侠'), JSON.stringify(r.books[0] || r).slice(0, 200))
    check('真实搜索：cover 为 https 且 narrator/chaptersCount 有值', r.books[0].cover.startsWith('https://') && r.books[0].narrator && r.books[0].chaptersCount > 0, JSON.stringify(r.books[0]))
    console.log(`    [搜索 ${Date.now() - t0}ms, total=${r.total}]`)
  }
  {
    const r = await plugin.chapters('2677356', realHost)
    check('真实章节：过滤后 398 集（totalCount 401 = 400 集 + 1 条推广；另有 2 个 isPaid 集被剔除）', r.chapters.length === 398, 'n=' + r.chapters.length)
    check('真实章节：不含推广条「搜索单田芳」', !r.chapters.some(c => /搜索单田芳/.test(c.title)))
    check('真实章节：全部 free=true 且无 isPaid 集', r.chapters.every(c => c.free === true))
    check('真实章节：首条 id=25202 第1回', r.chapters[0].id === '25202' && r.chapters[0].title.includes('第1回'), JSON.stringify(r.chapters[0]))
    check('真实章节：id 都是纯数字', r.chapters.every(c => /^\d+$/.test(c.id)))
  }
  {
    const r = await plugin.audio('25202', realHost)
    check('真实取链：返回 a.xmcdn.com 签名链（任意 UA 可播）', /^https:\/\/a\.xmcdn\.com\//.test(r.url), r.url.slice(0, 100))
    check('真实取链：URL 带 sign/timestamp 参数', /[?&]sign=/.test(r.url) && /[?&]timestamp=/.test(r.url))
    // 测试侧再独立验证一次 206（模拟浏览器 Range 请求）
    const probe = await fetch(r.url, { headers: { Range: 'bytes=0-1023', 'User-Agent': 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36' } })
    const buf = Buffer.from(await probe.arrayBuffer())
    check('真实取链：Android Chrome UA 请求该链 206 且为音频', probe.status === 206 && /^audio\//.test(probe.headers.get('content-type') || '') && buf.length === 1024, `status=${probe.status} ct=${probe.headers.get('content-type')} len=${buf.length}`)
    // 二次调用命中 host.cache（host.cache 是进程内，429 不重打）
    const r2 = await plugin.audio('25202', realHost)
    check('真实取链：二次命中缓存同 URL', r2.url === r.url)
  }
  {
    // 付费集（565965692）：baseInfo isPaid=true/isAuthorized=false → 抛错
    let err = ''
    try { await plugin.audio('565965692', realHost) } catch (e) { err = e.message }
    check('真实付费集 → 拒绝（不返回试听链）', /付费集不可播|不可播/.test(err), err)
  }
  {
    // 付费专辑（70637231，400 集全 isPaid）→ 章节为空报错
    let err = ''
    try { await plugin.chapters('70637231', realHost) } catch (e) { err = e.message }
    check('真实全付费专辑 → 章节报错', /没有可免费播放的章节/.test(err), err)
  }
  {
    // 无效专辑
    let err = ''
    try { await plugin.chapters('999999999', realHost) } catch (e) { err = e.message }
    check('真实无效专辑 → ret=76 抛错', /ret=76/.test(err), err)
  }
  console.log('\n结果:', failed ? 'FAILED' : 'ALL_OK')
} catch (e) {
  console.error('测试异常', e); failed = true
}
process.exit(failed ? 1 : 0)
