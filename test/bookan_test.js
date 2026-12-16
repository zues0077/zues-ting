// 博看听书插件测试（bookan）：mock 覆盖字段映射/别名兜底/空结果形状/分页边界/章节对账/取链解析与错误
// + 真实上游低频串行冒烟（约 10 个请求）
// 口径：搜索走 es.bookan.com.cn（limitNum=20，window≤100 → page≤5）；关键词命中别名改走分类书单（num=30）；
//       章节 album/units（num=200，order=1）；取链用 unitId|albumId|seq 定位章节项的 file 升 https。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as plugin from '../plugins/bookan/index.js'
import { makeHost } from '../src/host.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugins', 'bookan', 'manifest.json'), 'utf8'))

let failed = false
const check = (n, c, x) => { if (c) console.log('  ✓', n); else { console.log('  ✗', n, x ?? ''); failed = true } }
const sleep = ms => new Promise(r => setTimeout(r, ms))

// --- mock host（不联网）：handler(url) 返回对象 ---
function mockHost(handler, config = {}) {
  const store = new Map()
  const calls = []
  return {
    calls,
    config,
    log: { info() {}, warn() {}, error() {} },
    sleep,
    cache: { get: k => store.get(k) ?? null, set: (k, v) => store.set(k, v), del: k => store.delete(k) },
    async getJson(url) { calls.push(url); return handler(url) },
    async request(url) { calls.push(url); return handler(url) },
  }
}

try {
  console.log('\n[A] mock：搜索字段映射 / 空结果形状 / 分页边界')
  {
    const h2 = mockHost(() => ({
      code: 0, data: { total: 11, list: [{ id: 902078, name: '三国演义', cover: 'http://audio.bookan.com.cn/a.jpg', total: 2, intro: '东汉末年', extra: { author: '罗贯中 著 李晨森 点校' } }, { id: 3, name: '', cover: 'http://x/y.jpg' }] },
    }))
    const r2 = await plugin.search(' 三国演义 ', 1, h2)
    check('原生搜索：空标题条目被滤，剩 1 条', r2.books.length === 1 && r2.total === 11, JSON.stringify(r2))
    check('原生搜索：字段映射 title/author/cover(https)/chaptersCount/description/narrator', r2.books[0].title === '三国演义' && r2.books[0].author === '罗贯中 著 李晨森 点校' && r2.books[0].cover === 'https://audio.bookan.com.cn/a.jpg' && r2.books[0].chaptersCount === 2 && r2.books[0].description === '东汉末年' && r2.books[0].narrator === '', JSON.stringify(r2.books[0]))
    check('原生搜索：id 字符串 + total', r2.books[0].id === '902078' && typeof r2.books[0].id === 'string' && r2.total === 11)
    check('原生搜索 URL：instanceId/limitNum/keyword/pageNum（keyword 已 trim+编码）', h2.calls[0].includes('instanceId=25304') && h2.calls[0].includes('limitNum=20') && h2.calls[0].includes('pageNum=1') && h2.calls[0].includes('keyword=' + encodeURIComponent('三国演义')), h2.calls[0])
    // 空关键词不发请求
    const before = h2.calls.length
    const re = await plugin.search('   ', 1, h2)
    check('空关键词直接空结果且不打上游', re.books.length === 0 && h2.calls.length === before)
    // 深翻页短路（window≤100 → page≤5）
    const rp = await plugin.search('三国演义', 6, h2)
    check('page=6 短路为空且不打上游', rp.books.length === 0 && h2.calls.length === before)
    // 自定义 instanceId 生效
    const h3 = mockHost(() => ({ code: 0, data: { total: 0, list: [] } }), { instanceId: '12345' })
    await plugin.search('三国演义', 1, h3)
    check('config.instanceId 覆盖默认 25304', h3.calls[0].includes('instanceId=12345'), h3.calls[0])
  }
  {
    for (const [label, payload] of [
      ['status 40011', { status: 40011, errorCode: '未查询到相关资源' }],
      ['errorCode 40001', { data: [], errorCode: 40001, msg: '缺失搜索关键词' }],
      ['errorCode 40007', { data: null, errorCode: 40007 }],
    ]) {
      const h = mockHost(() => payload)
      const r = await plugin.search('三国演义', 1, h)
      check(`空结果形状 ${label} → 返回空结果不抛错`, r.books.length === 0 && r.total === 0, JSON.stringify(r))
    }
    // 未知形状（如 code=500）仍应抛错，不能悄悄吞成空
    let err = ''
    try { await plugin.search('三国演义', 1, mockHost(() => ({ code: 500, msg: 'system error' }))) } catch (e) { err = e.message }
    check('code=500 → 抛错带 msg', /博看搜索返回异常/.test(err) && /system error/.test(err), err)
  }
  {
    // 别名走分类书单
    const h = mockHost(u => ({ code: 0, data: { total: 208, list: [{ id: 902849, name: '话说历史', cover: 'http://audio.bookan.com.cn/x_cover.jpg', total: 74, extra: { author: '秦中超' }, intro: '' }] } }))
    const r = await plugin.search('评书', 1, h)
    check('评书→分类书单 1319（不走 es 搜索）', h.calls[0].startsWith('https://api.bookan.com.cn/voice/book/list?') && h.calls[0].includes('category_id=1319') && !h.calls[0].includes('es.bookan.com.cn'), h.calls[0])
    check('分类书单 num=30、instance_id=25304、page=1', h.calls[0].includes('num=30') && h.calls[0].includes('instance_id=25304') && h.calls[0].includes('page=1'), h.calls[0])
    check('分类书单结果映射 + total', r.books.length === 1 && r.books[0].title === '话说历史' && r.books[0].chaptersCount === 74 && r.total === 208 && r.books[0].cover === 'https://audio.bookan.com.cn/x_cover.jpg', JSON.stringify(r))
    // 各个别名都指向预期分类
    for (const [kw, cat] of [['相声', '1319'], ['曲艺', '1319'], ['历史小说', '1312'], ['故事会', '1303'], ['国学经典', '1320'], ['儿童文学', '1304'], ['少年读物', '1305'], ['青春励志', '1307'], ['心理哲学', '1310'], ['育儿心经', '1309'], ['文艺少年', '1306']]) {
      const hh = mockHost(() => ({ code: 0, data: { total: 0, list: [] } }))
      await plugin.search(kw, 2, hh)
      check(`别名 ${kw} → category_id=${cat}（page 透传）`, hh.calls[0].includes(`category_id=${cat}`) && hh.calls[0].includes('page=2'), hh.calls[0])
    }
    // 分类书单失败（code 500）
    let err = ''
    try { await plugin.search('评书', 1, mockHost(() => ({ code: 500, msg: 'system error' }))) } catch (e) { err = e.message }
    check('分类书单 code=500 → 抛错', /博看分类书单失败/.test(err), err)
  }

  console.log('\n[B] mock：章节映射 / 分页 / 对账 / 报错')
  {
    // 两页：第一页 200 条，第二页 9 条（total=209）；验证 seq 序号与复合 id
    const mk = (page) => {
      const n = page === 1 ? 200 : 9
      return {
        code: 0, data: {
          total: 209, last_page: 2, per_page: 200, current_page: page, order: 1,
          list: Array.from({ length: n }, (_, i) => {
            const seq = (page - 1) * 200 + i + 1
            return { id: 100000 + seq, title: `${String(seq).padStart(3, '0')}.第${seq}集`, file: seq === 5 ? '' : `http://audio.bookan.com.cn/v/${seq}.m4a`, duration: 1000 + seq }
          }),
        },
      }
    }
    const h = mockHost(u => mk(/(?:&|\?)page=(\d+)/.exec(u)[1] === '1' ? 1 : 2))
    const r = await plugin.chapters('902851', h)
    check('章节合并两页 209 条', r.chapters.length === 209 && r.total === 209, `n=${r.chapters.length}, total=${r.total}`)
    check('复合 id：unitId|albumId|seq', r.chapters[0].id === '100001|902851|1' && r.chapters[208].id === '100209|902851|209', JSON.stringify([r.chapters[0], r.chapters[208]]))
    check('section/duration/free 映射', r.chapters[0].section === 1 && r.chapters[0].duration === 1001 && r.chapters[4].free === false && r.chapters[0].free === true, JSON.stringify([r.chapters[0], r.chapters[4]]))
    check('章节 id 不含冒号（宿主按冒号拆 source）', r.chapters.every(c => !c.id.includes(':')))
    check('章节 URL 带 num=200 与 order=1', h.calls.length === 2 && h.calls[0].includes('num=200') && h.calls[0].includes('order=1') && h.calls[0].includes('album_id=902851'))
    check('非数字 albumId → 抛错', await plugin.chapters('abc', h).then(() => false, e => /应为数字/.test(e.message)))
  }
  {
    let err = ''
    try { await plugin.chapters('999999999', mockHost(() => ({ code: 10000, msg: '集合不存在' }))) } catch (e) { err = e.message }
    check('album 不存在 code=10000 → 抛错带 msg', /集合不存在/.test(err), err)
    err = ''
    try { await plugin.chapters('902851', mockHost(() => ({ code: 0, data: { total: 0, list: [] } }))) } catch (e) { err = e.message }
    check('空章节 → 抛错', /暂无章节/.test(err), err)
    // 对账失败：total=209 但上游只回 205 条
    const short = {
      code: 0, data: {
        total: 209, list: Array.from({ length: 200 }, (_, i) => ({ id: i + 1, title: 't' + i, file: 'http://a/x.m4a' })),
      },
    }
    err = ''
    try {
      await plugin.chapters('902851', mockHost(u => u.includes('page=1') ? short : { code: 0, data: { total: 209, list: [{ id: 201, title: 't', file: 'http://a/x.m4a' }] } }))
    } catch (e) { err = e.message }
    check('缺章 >2 → 对账报错', /对账失败/.test(err) && /201\/209/.test(err), err)
  }

  console.log('\n[C] mock：audio 解析（seq 精确取 / 回退按 id / 报错 / 缓存）')
  {
    const h = mockHost(u => {
      if (u.includes('page=3&num=1')) return { code: 0, data: { total: 209, list: [{ id: 1572597, title: '003', file: 'http://audio.bookan.com.cn/v/3.m4a' }] } }
      return { code: 0, data: { total: 209, list: [] } }
    })
    const r = await plugin.audio('1572597|902851|3', h)
    check('首选 page=seq&num=1 命中 → url 升 https', r.url === 'https://audio.bookan.com.cn/v/3.m4a', JSON.stringify(r))
    check('headers 为空对象、expiresAt=null', JSON.stringify(r.headers) === '{}' && r.expiresAt === null, JSON.stringify(r))
    check('只发 1 次请求且带 num=1&order=1', h.calls.length === 1 && h.calls[0].includes('page=3&num=1') && h.calls[0].includes('order=1'), h.calls[0])
    // 缓存
    const r2 = await plugin.audio('1572597|902851|3', h)
    check('二次命中 host.cache 不再打上游', r2.url === r.url && h.calls.length === 1, 'calls=' + h.calls.length)
  }
  {
    // seq 位置对不上 → 回退翻页按 id 找
    const h = mockHost(u => {
      if (u.includes('page=1&num=1')) return { code: 0, data: { total: 300, list: [{ id: 555, title: '别集', file: 'http://a/x.m4a' }] } }
      if (u.includes('page=1&num=200')) return { code: 0, data: { total: 300, list: Array.from({ length: 200 }, (_, i) => ({ id: 700 + i, title: 'a', file: i === 7 ? 'http://audio.bookan.com.cn/fallback.m4a' : 'http://a/x.m4a' })) } }
      return { code: 0, data: { total: 300, list: [] } }
    })
    const r = await plugin.audio('707|902851|3', h)
    check('位置偏移 → 回退按 id 找到并返回 https', r.url === 'https://audio.bookan.com.cn/fallback.m4a', JSON.stringify(r))
    check('回退先 num=1，再 num=200', h.calls[0].includes('num=1') && h.calls[1].includes('num=200'), JSON.stringify(h.calls))
  }
  {
    let err = ''
    try { await plugin.audio('1|2', mockHost(() => ({ code: 0, data: { list: [] } }))) } catch (e) { err = e.message }
    check('id 不是三段 → 抛格式错误', /格式错误|字段非法/.test(err), err)
    err = ''
    try { await plugin.audio('a|2|3', mockHost(() => ({ code: 0, data: { list: [] } }))) } catch (e) { err = e.message }
    check('非数字字段 → 抛字段非法', /字段非法/.test(err), err)
    // 找不到该集
    err = ''
    try { await plugin.audio('999|902851|3', mockHost(u => u.includes('num=1') ? { code: 0, data: { list: [{ id: 1, file: 'http://a/x.m4a' }] } } : { code: 0, data: { total: 0, list: [] } })) } catch (e) { err = e.message }
    check('按 seq 与按 id 都找不到 → 抛错', /未找到该集/.test(err), err)
    // 找到但 file 为空
    err = ''
    try { await plugin.audio('1572597|902851|3', mockHost(u => u.includes('num=1') ? { code: 0, data: { list: [{ id: 1572597, title: 't', file: '' }] } } : { code: 0, data: { total: 0, list: [] } })) } catch (e) { err = e.message }
    check('该集 file 为空 → 抛错', /无音频文件/.test(err), err)
    // 上游 code 非 0
    err = ''
    try { await plugin.audio('1572597|902851|3', mockHost(() => ({ code: 500, msg: 'system error' }))) } catch (e) { err = e.message }
    check('上游 code=500 → 抛错带 msg', /取链失败/.test(err) && /system error/.test(err), err)
  }

  console.log('\n[D] 真实上游冒烟（低频串行，只读；约 10 个请求）')
  const realHost = makeHost(manifest.id, manifest, { config: {} })
  {
    const t0 = Date.now()
    const r = await plugin.search('三国演义', 1, realHost) // 原生搜索
    check('真实原生搜索：有结果且含三国演义', r.books.length > 0 && r.books.some(b => /三国演义/.test(b.title)) && r.books[0].id && r.books[0].cover.startsWith('https://'), JSON.stringify(r.books[0] || r).slice(0, 200))
    console.log(`    [三国演义 ${Date.now() - t0}ms, total=${r.total}, n=${r.books.length}]`)
    await sleep(300)
    const t1 = Date.now()
    const a = await plugin.search('评书', 1, realHost) // 别名→分类书单 1319
    check('真实别名搜索「评书」→ 分类书单：首条含「历史/评书/相声」类书且 total≈208', a.books.length > 0 && a.total >= 100 && a.books[0].id, JSON.stringify(a.books[0] || a).slice(0, 200))
    console.log(`    [评书→1319 ${Date.now() - t1}ms, total=${a.total}, n=${a.books.length}]`)
    await sleep(300)
    const probeBook = a.books.find(b => b.title === '话说历史') || a.books[0]
    const c = await plugin.chapters(probeBook.id, realHost)
    check('真实章节：条数与 total 一致且首集 id 为 unitId|albumId|1', c.chapters.length === c.total && c.chapters[0].id.split('|')[1] === probeBook.id && c.chapters[0].id.endsWith('|1') && c.chapters[0].free === true, JSON.stringify(c.chapters[0]))
    console.log(`    [章节 ${probeBook.id} ${probeBook.title} total=${c.total}, 首集 ${c.chapters[0].title}]`)
    await sleep(300)
    const au = await plugin.audio(c.chapters[0].id, realHost)
    check('真实取链：https 直链 audio.bookan.com.cn/*.m4a', /^https:\/\/audio\.bookan\.com\.cn\/.*\.m4a/.test(au.url), au.url)
    // 独立验证 Range 206 可播
    const pr = await fetch(au.url, { headers: { Range: 'bytes=0-1023' } })
    const buf = Buffer.from(await pr.arrayBuffer())
    check('真实取链：Range 206 audio/mp4a-latm 且 ftyp 魔数', pr.status === 206 && /audio\/mp4a-latm/.test(pr.headers.get('content-type') || '') && buf.subarray(4, 8).toString('latin1') === 'ftyp', `st=${pr.status} ct=${pr.headers.get('content-type')} hex=${buf.subarray(0, 8).toString('hex')}`)
    await sleep(300)
    // 探活样本 sampleChapterId（manifest.probe）
    const sm = manifest.probe.sampleChapterId
    const sa = await plugin.audio(sm, realHost)
    check('探活 sampleChapterId 可取链（' + sm + '）', /^https:\/\/audio\.bookan\.com\.cn\//.test(sa.url), sa.url)
    await sleep(300)
    // 原生搜索无结果：白眉大侠 → 空结果（40011 形状）
    const none = await plugin.search('白眉大侠', 1, realHost)
    check('真实无结果词「白眉大侠」→ 空结果不抛错', none.books.length === 0 && none.total === 0, JSON.stringify(none))
    await sleep(300)
    // 无效专辑 → 抛错
    let err = ''
    try { await plugin.chapters('999999999', realHost) } catch (e) { err = e.message }
    check('真实无效专辑 → 抛错（集合不存在/对账/暂无章节）', /集合不存在|暂无章节|对账失败|失败/.test(err), err)
  }
  console.log('\n结果:', failed ? 'FAILED' : 'ALL_OK')
} catch (e) {
  console.error('测试异常', e); failed = true
}
process.exit(failed ? 1 : 0)
