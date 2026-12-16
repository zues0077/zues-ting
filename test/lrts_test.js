// 懒人听书插件测试（lrts）：mock 覆盖业务 status 判定（资源已下线/收费未购买不伪装成空目录）、
// 空目录抛错、正常目录映射、复合章节 id、取链 status、长整数保真；外加一次真实上游低频冒烟（2 个请求）。
import * as plugin from '../plugins/lrts/index.js'

let failed = false
const check = (n, c, x) => { if (c) console.log('  ✓', n); else { console.log('  ✗', n, x ?? ''); failed = true } }
const sleep = ms => new Promise(r => setTimeout(r, ms))

// ---- mock host（不联网）：getText 返回 handler(url) 给出的 JSON 文本 ----
function mockHost(handler) {
  const calls = []
  return {
    calls,
    config: {},
    log: { info() {}, warn() {}, error() {} },
    sleep,
    async getText(url) { calls.push(url); const v = handler(url); return typeof v === 'string' ? v : JSON.stringify(v) },
    async getJson(url) { calls.push(url); const v = handler(url); return typeof v === 'string' ? JSON.parse(v) : v },
  }
}

// 一份正常目录响应：sections 在顶层、list 在顶层（data 为 null），sectionId 17 位长整数
const menuOk = (n = 2) => JSON.stringify({
  apiStatus: 0, status: 0, msg: '', data: null, bookId: 6522, sections: n, userType: 0,
  list: Array.from({ length: n }, (_, i) => ({
    id: `65220000000${i + 1}`, sectionId: `65220000000${i + 1}`, section: i + 1,
    name: `乱世枭雄00${i + 1}`, length: 1535,
  })),
})

try {
  console.log('\n[A] chapters：业务 status 判定（不再把「资源已下线」当成功空目录）')
  {
    // 上游实测响应：HTTP 200 + apiStatus=0 + status=1 + msg=资源已下线
    const offline = JSON.stringify({ apiStatus: 0, status: 1, msg: '资源已下线', data: null, bookId: 0, sections: 0, userType: 0, list: null })
    const h = mockHost(() => offline)
    let err = ''
    try { await plugin.chapters('3108', h) } catch (e) { err = e.message }
    check('status=1 资源已下线 → 抛错且带上游 msg 与 bookId', /资源已下线/.test(err) && /3108/.test(err), err)
    check('status=1 只打一次上游（不翻页、不重试）', h.calls.length === 1, h.calls.length)
  }
  {
    // status=2（收费章节未购买）同样不能当成功
    const paid = JSON.stringify({ apiStatus: 0, status: 2, msg: '收费章节未购买', list: [] })
    let err = ''
    try { await plugin.chapters('3108', mockHost(() => paid)) } catch (e) { err = e.message }
    check('status=2 收费未购买 → 抛错', /status=2/.test(err) && /收费章节未购买/.test(err), err)
  }
  {
    // status=0 但 list 空、sections=0：兜底也抛错（不返回空目录）
    const empty = JSON.stringify({ apiStatus: 0, status: 0, msg: '', bookId: 9, sections: 0, list: [] })
    let err = ''
    try { await plugin.chapters('9', mockHost(() => empty)) } catch (e) { err = e.message }
    check('status=0 但 0 集 → 抛错（不返回空目录）', /没有可播放的章节/.test(err), err)
  }

  console.log('\n[B] chapters：正常目录映射 + 长整数保真')
  {
    const h = mockHost(() => menuOk(2))
    const r = await plugin.chapters('6522', h)
    check('返回 2 集、total=2', r.chapters.length === 2 && r.total === 2, JSON.stringify(r))
    check('复合 id = sectionId|bookId|section', r.chapters[0].id === '652200000001|6522|1', r.chapters[0].id)
    // 17 位 sectionId 必须保真是字符串，不能被 JSON.parse 截成 6.522e+11
    check('长整数 sectionId 保真（未丢精度）', r.chapters[0].id.startsWith('652200000001|'), r.chapters[0].id)
    check('标题/时长映射', r.chapters[1].title === '乱世枭雄002' && r.chapters[1].duration === 1535, JSON.stringify(r.chapters[1]))
    check('请求 URL 含 bookId/pageNum/pageSize=10', h.calls[0].includes('bookId=6522') && h.calls[0].includes('pageNum=1') && h.calls[0].includes('pageSize=10'), h.calls[0])
  }
  {
    // 翻页：第一页满 10 条才会翻第二页；第二页不足 10 条即停
    const page1 = JSON.stringify({ apiStatus: 0, status: 0, msg: '', sections: 12, list: Array.from({ length: 10 }, (_, i) => ({ sectionId: `90000000000${i}`, section: i + 1, name: `第${i + 1}集`, length: 10 })) })
    const page2 = JSON.stringify({ apiStatus: 0, status: 0, msg: '', sections: 12, list: Array.from({ length: 2 }, (_, i) => ({ sectionId: `90000000001${i}`, section: 11 + i, name: `第${11 + i}集`, length: 10 })) })
    const h = mockHost(u => (u.includes('pageNum=1') ? page1 : page2))
    const r = await plugin.chapters('6522', h)
    check('翻 2 页取全 12 集', r.chapters.length === 12 && h.calls.length === 2, `${r.chapters.length} / ${h.calls.length}`)
  }
  {
    // 对账：total=100 但只取到 3 集 → 抛错（可能限流静默漏章）
    const partial = JSON.stringify({ apiStatus: 0, status: 0, msg: '', sections: 100, list: [{ sectionId: '900000000001', section: 1, name: '第1集' }] })
    let err = ''
    try { await plugin.chapters('6522', mockHost(() => partial)) } catch (e) { err = e.message }
    check('缺章 > 2 → 抛对账错误', /对账失败/.test(err), err)
  }
  {
    // 483 风控仍按原逻辑重试（apiStatus=483 → sleep 后重试，重试成功即通过）
    let n = 0
    const h = mockHost(() => (++n < 2 ? JSON.stringify({ apiStatus: 483, status: 0, msg: '请求验证失败' }) : menuOk(1)))
    const r = await plugin.chapters('6522', h)
    check('apiStatus=483 重试后成功', r.chapters.length === 1 && h.calls.length === 2, `${r.chapters.length} / ${h.calls.length}`)
  }

  console.log('\n[C] audio：取链 status 判定')
  {
    const ok = JSON.stringify({ apiStatus: 0, status: 0, msg: '', list: [{ path: 'https://cdn.example/a.mp3' }] })
    const r = await plugin.audio('652200000001|6522|1', mockHost(() => ok))
    check('正常取链返回 url + Referer 头', r.url === 'https://cdn.example/a.mp3' && r.headers.Referer === 'https://m.lrts.me/', JSON.stringify(r))
  }
  {
    const down = JSON.stringify({ apiStatus: 0, status: 1, msg: '资源已下线', list: [] })
    let err = ''
    try { await plugin.audio('652200000001|6522|1', mockHost(() => down)) } catch (e) { err = e.message }
    check('取链 status=1 资源已下线 → 抛错带 msg', /取链失败/.test(err) && /资源已下线/.test(err), err)
  }
  {
    const unpaid = JSON.stringify({ apiStatus: 0, status: 2, msg: '收费章节未购买', list: [] })
    let err = ''
    try { await plugin.audio('652200000001|6522|1', mockHost(() => unpaid)) } catch (e) { err = e.message }
    check('取链 status=2 收费未购买 → 抛错带 msg', /收费章节未购买/.test(err), err)
  }
  {
    let err = ''
    try { await plugin.audio('bad-format', mockHost(() => '{}')) } catch (e) { err = e.message }
    check('章节 id 缺复合段 → 抛格式错误', /格式错误/.test(err), err)
  }

  console.log('\n[D] 真实上游低频冒烟（2 个请求）')
  {
    // 用真实 host 只测两件事：已知下线书必须抛错；正常书能取到章节
    const { makeHost } = await import('../src/host.js')
    const host = makeHost({ config: {}, log: { info() {}, warn() {}, error() {} } })
    let err = ''
    try { await plugin.chapters('3108', host) } catch (e) { err = e.message }
    check('真实上游：bookId=3108（已下线）→ 抛错', /不可用|已下线|没有可播放/.test(err), err)
    await sleep(400)
    let r = null
    try { r = await plugin.chapters('6522', host) } catch (e) { err = e.message }
    check('真实上游：bookId=6522 正常取到章节', !!r && r.chapters.length > 0, r ? r.chapters.length : err)
  }

  console.log('\n结果:', failed ? 'FAIL' : 'ALL_OK')
} catch (e) {
  console.error('测试异常:', e)
  failed = true
}
process.exit(failed ? 1 : 0)
