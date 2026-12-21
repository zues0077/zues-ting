// legado 引擎单元测试：HTML 解析 / 选择器 / JSONPath / 规则语法 / 模板 / JS 规则
// 跑法：node test/legado_engine_test.js
import assert from 'node:assert/strict'
import { parseHtml, walkElements } from '../plugins/legado/lib/html.js'
import { query, queryOne } from '../plugins/legado/lib/jsonpath.js'
import { selectElements, elementAttr, splitAtRule } from '../plugins/legado/lib/select.js'
import { makeCtx, evalRule, evalListRule, renderTemplate } from '../plugins/legado/lib/rule.js'
import { parseUrlSpec, renderUrlTemplate, parseHeaders } from '../plugins/legado/lib/request.js'
import { pickSources } from '../plugins/legado/lib/filter.js'

let pass = 0, fail = 0
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ✓', name) }
  catch (e) { fail++; console.log('  ✗', name, '→', e.message) }
}

const HTML = `<!DOCTYPE html><html><body>
<div class="slist">
  <a href="/book/1.html"><img src="/img/1.jpg"><h3>白眉大侠</h3><p>单田芳</p><p>完结</p><p>评书</p></a>
  <a href="/book/2.html"><img src="/img/2.jpg"><h3>三侠五义</h3><p>单田芳</p><p>连载</p><p>评书</p></a>
</div>
<ul class="plist"><li><a href="/play/1-1.html">第一回</a></li><li><a href="/play/1-2.html">第二回</a></li></ul>
<audio id="player" src="/audio/1.mp3"></audio>
<div class="book-meta">主播：张三</div>
<span class="peo">张三／12</span>
<div class="intro-content">简介文字</div>
<table><tr><td><a href="/x">A</a></td></tr></table>
</body></html>`

console.log('\n[1] HTML 解析')
await t('解析出元素树', () => {
  const root = parseHtml(HTML)
  const divs = []
  walkElements(root, el => { if (el.name === 'div') divs.push(el) })
  assert.ok(divs.length >= 3)
})
await t('文本解码实体', () => {
  const root = parseHtml('<p>a &amp; b &lt;c&gt;</p>')
  const els = selectElements(root, 'tag.p')
  assert.equal(elementAttr(els[0], 'text'), 'a & b <c>')
})
await t('void 标签不吞后续', () => {
  const root = parseHtml('<div><img src="a"><span>x</span></div>')
  const spans = selectElements(root, 'tag.span')
  assert.equal(spans.length, 1)
})

console.log('\n[2] 选择器')
await t('class.slist@tag.a 选出 2 个', () => {
  const root = parseHtml(HTML)
  const els = selectElements(root, 'class.slist@tag.a')
  assert.equal(els.length, 2)
})
await t('索引 .0 / .1 / .-1', () => {
  const root = parseHtml(HTML)
  assert.equal(selectElements(root, 'class.slist@tag.a.0').length, 1)
  assert.equal(selectElements(root, 'class.slist@tag.a.1').length, 1)
  assert.equal(elementAttr(selectElements(root, 'class.slist@tag.a.1@tag.h3')[0], 'text'), '三侠五义')
})
await t('.book-meta 点号 class 简写', () => {
  const root = parseHtml(HTML)
  const els = selectElements(root, '.book-meta')
  assert.equal(elementAttr(els[0], 'text'), '主播：张三')
})
await t('tag.a@href 取属性', () => {
  const root = parseHtml(HTML)
  const els = selectElements(root, 'class.plist@tag.li@tag.a')
  assert.equal(els.length, 2)
  assert.equal(elementAttr(els[0], 'href'), '/play/1-1.html')
})
await t('id.player@src', () => {
  const root = parseHtml(HTML)
  const els = selectElements(root, 'id.player')
  assert.equal(elementAttr(els[0], 'src'), '/audio/1.mp3')
})
await t('a@href（tag 后直接属性）', () => {
  const root = parseHtml('<a href="/h">t</a>')
  const els = selectElements(root, 'tag.a')
  assert.equal(elementAttr(els[0], 'href'), '/h')
})
await t('outerBody 返回根', () => {
  const root = parseHtml(HTML)
  const els = selectElements(root, 'outerBody')
  assert.equal(els.length, 1)
})
await t('属性选择器 [name="description"]', () => {
  const root = parseHtml('<meta name="description" content="描述"><p>x</p>')
  const els = selectElements(root, '[name="description"]')
  assert.equal(els.length, 1)
  assert.equal(elementAttr(els[0], 'content'), '描述')
})
await t('后代 CSS：.content_center a.1', () => {
  const root = parseHtml('<div class="content_center"><a>一</a><a>二</a></div>')
  const els = selectElements(root, '.content_center@tag.a.1')
  assert.equal(elementAttr(els[0], 'text'), '二')
})

console.log('\n[3] JSONPath')
const JSOND = {
  result: { songs: [{ id: 1, name: 'A', album: { name: 'Al1' }, artists: [{ name: 'X' }] }, { id: 2, name: 'B', album: { name: 'Al2' }, artists: [{ name: 'Y' }] }] },
  data: { list: [{ title: 't1', playUrl64: 'http://a/1.mp3' }, { title: 't2', playPathAacv224: 'http://a/2.mp3' }], maxPageId: 5 },
  docs: [{ id: 'd1', url: '/album/1' }],
  info: { Datas: [{ id: 11, name: 'n1' }] },
  '0': { items: [{ id: 1 }] },
  items: [{ id: 1, fullSong: 1 }, { id: 2, fullSong: null }],
  voicelist: [{ id: 7, name: 'v' }],
}
await t('$.result.songs', () => {
  assert.equal(query(JSOND, '$.result.songs').length, 1)
  assert.equal(query(JSOND, '$.result.songs[*]').length, 2)
})
await t('$..docs.*', () => {
  const r = query(JSOND, '$..docs.*')
  assert.ok(r.length >= 1)
})
await t('$.data.list[-1].title', () => {
  assert.equal(queryOne(JSOND, '$.data.list[-1].title'), 't2')
})
await t('$.data.items[?(@.fullSong != null)]', () => {
  const r = query(JSOND, '$.items[?(@.fullSong != null)]')
  assert.equal(r.length, 1)
  assert.equal(r[0].id, 1)
})
await t('$..bookList[*] 递归', () => {
  const d = { data: { bookList: [{ bookName: 'b1' }] } }
  const r = query(d, '$..bookList[*]')
  assert.ok(JSON.stringify(r).includes('b1'))
})

console.log('\n[4] 规则语法')
await t('选择器@attr → 文本', async () => {
  const root = parseHtml(HTML)
  const ctx = makeCtx({ kind: 'html', root })
  assert.equal(await evalRule('class.slist@tag.a.0@tag.h3@text', ctx), '白眉大侠')
})
await t('末段是属性名（tag.a@href）', async () => {
  const root = parseHtml(HTML)
  const ctx = makeCtx({ kind: 'html', root })
  assert.equal(await evalRule('class.plist@tag.li.0@tag.a@href', ctx), '/play/1-1.html')
})
await t('|| 回退', async () => {
  const root = parseHtml(HTML)
  const ctx = makeCtx({ kind: 'html', root })
  assert.equal(await evalRule('class.nope@text||class.book-meta@text', ctx), '主播：张三')
})
await t('&& 拼接', async () => {
  const root = parseHtml(HTML)
  const ctx = makeCtx({ kind: 'html', root })
  const v = await evalRule('class.book-meta@text&&class.peo@text', ctx)
  assert.ok(v.includes('主播：张三') && v.includes('张三／12'))
})
await t('selfFallback：item 自身就是目标元素', async () => {
  const root = parseHtml('<a href="/b/1.html"><h3>书名一</h3></a>')
  const ctx = makeCtx({ kind: 'html', root, selfFallback: true })
  // bookList=tag.a 选出的 item 是 a 标签，bookUrl=tag.a@href 用自身兜底
  assert.equal(await evalRule('tag.a@href', ctx), '/b/1.html')
  assert.equal(await evalRule('tag.h3@text', ctx), '书名一')
})
await t('##正则## 清洗（去前缀）', async () => {
  const root = parseHtml(HTML)
  const ctx = makeCtx({ kind: 'html', root })
  assert.equal(await evalRule('class.book-meta@text##.*主播：##', ctx), '张三')
})
await t('##正则## 替换（$1）', async () => {
  const root = parseHtml(HTML)
  const ctx = makeCtx({ kind: 'html', root })
  assert.equal(await evalRule('class.peo@text##(\\d+)##N$1', ctx), '张三／N12')
})
await t('JSON 规则 $.a.b', async () => {
  const ctx = makeCtx({ kind: 'json', root: JSOND })
  assert.equal(await evalRule('$.data.list[0].title', ctx), 't1')
})
await t('JSON 列表规则', async () => {
  const ctx = makeCtx({ kind: 'json', root: JSOND })
  const r = await evalListRule('$.result.songs', ctx)
  assert.equal(r.length, 1)
  assert.equal(r[0].length, 2)
})
await t('@js: 规则', async () => {
  const ctx = makeCtx({ kind: 'html', root: parseHtml(HTML), baseUrl: 'http://x/book/1.html' })
  const v = await evalRule('@js:"http://mobile/album/" + baseUrl.split("/")[3]', ctx)
  assert.ok(v.startsWith('http://mobile/album/'))
})
await t('<js> 块用 result', async () => {
  const ctx = makeCtx({ kind: 'html', root: parseHtml(HTML), result: 'abc' })
  assert.equal(await evalRule('<js>result.toUpperCase()</js>', ctx), 'ABC')
})
await t('规则内嵌 <js>', async () => {
  const ctx = makeCtx({ kind: 'html', root: parseHtml(HTML) })
  const v = await evalRule('class.book-meta@text<js>result + "!"</js>', ctx)
  assert.equal(v, '主播：张三!')
})
await t('{{}} 模板 key/page', () => {
  const ctx = makeCtx({ key: '白眉', page: 3 })
  assert.equal(renderTemplate('{{key}}-{{page}}', ctx), '白眉-3')
  assert.equal(renderTemplate('{{page-1}}', ctx), '2')
})
await t('{{$.id}} 模板', () => {
  const ctx = makeCtx({ kind: 'json', root: { id: 42 } })
  assert.equal(renderTemplate('https://x/song?id={{$.id}}', ctx), 'https://x/song?id=42')
})
await t('@put / @get 变量', async () => {
  const root = parseHtml(HTML)
  // legado 语义：@put:{变量名: 规则字段名}，字段名在当前 ruleSearch 等规则表里查
  const ctx = makeCtx({ kind: 'html', root, vars: {}, ruleFields: { nm: 'class.book-meta@text' } })
  await evalRule('class.book-meta@text@put:{v:nm}', ctx)
  assert.equal(ctx.vars.v, '主播：张三')
  assert.equal(await evalRule('@get:{v}', ctx), '主播：张三')
})
await t('嵌套 JS：@js: 里用 java.getString', async () => {
  const ctx = makeCtx({ kind: 'json', root: JSOND })
  const v = await evalRule('$.data.list[0].title@js:java.getString("$.data.maxPageId")', ctx)
  assert.equal(v, '5')
})
await t('splitAtRule 不在 <js> 内切 @', () => {
  const parts = splitAtRule('tag.a@href<js>x@y</js>')
  assert.equal(parts.length, 2)
})

console.log('\n[5] URL 构建')
await t('parseUrlSpec 普通 GET', () => {
  const { url, opts } = parseUrlSpec('https://x.com/search?k={{key}}'.replace('{{key}}', 'a'), {})
  assert.equal(url, 'https://x.com/search?k=a')
  assert.deepEqual(opts, {})
})
await t('parseUrlSpec 带 POST 选项（单引号宽松 JSON）', () => {
  const raw = `https://nesbookt.com/api/book/bookSearch,{\n'method': 'POST',\n'body': '{"searchTerms": "白眉"}',\n'headers': {'User-Agent': 'Dalvik'}\n}`
  const { url, opts } = parseUrlSpec(raw, {})
  assert.equal(url, 'https://nesbookt.com/api/book/bookSearch')
  assert.equal(opts.method, 'POST')
  assert.ok(String(opts.body).includes('白眉'))
  assert.equal(opts.headers['User-Agent'], 'Dalvik')
})
await t('相对地址补全', () => {
  const { url } = parseUrlSpec('/search?keyword=x', { baseUrl: 'http://www.audio699.com' })
  assert.equal(url, 'http://www.audio699.com/search?keyword=x')
})
await t('parseHeaders 纯 UA 字符串', () => {
  const h = parseHeaders('Mozilla/5.0 (Linux)')
  assert.equal(h['User-Agent'], 'Mozilla/5.0 (Linux)')
})
await t('parseHeaders JSON', () => {
  const h = parseHeaders('{"User-Agent":"UA1","Referer":"https://r/"}')
  assert.equal(h['Referer'], 'https://r/')
})
await t('renderUrlTemplate page-1', () => {
  assert.equal(renderUrlTemplate('http://x?pn={{page-1}}', { page: 3 }), 'http://x?pn=2')
})

console.log('\n[6] 源筛选')
await t('pickSources 过滤需登录/Java重/非音频', () => {
  const all = [
    { bookSourceName: 'ok1', bookSourceType: 1, searchUrl: 'http://a/s?k={{key}}' },
    { bookSourceName: 'login', bookSourceType: 1, searchUrl: 'http://b/s', loginUrl: 'http://b/login' },
    { bookSourceName: 'java', bookSourceType: 1, searchUrl: 'http://c/s', ruleContent: { content: '<js>JavaImporter(java.lang)</js>' } },
    { bookSourceName: 'novel', bookSourceType: 0, searchUrl: 'http://d/s' },
    { bookSourceName: 'nosearch', bookSourceType: 1, searchUrl: '' },
  ]
  const { picked, skipped } = pickSources(all)
  assert.equal(picked.length, 1)
  assert.equal(picked[0].bookSourceName, 'ok1')
  assert.equal(skipped.login, 1)
  assert.equal(skipped.heavyJava, 1)
  assert.equal(skipped.notAudio, 1)
  assert.equal(skipped.noSearch, 1)
})

await t('pickSources 精选白名单命中时只留白名单源', async () => {
  const crypto = await import('node:crypto')
  const sidOf = s => crypto.createHash('sha1').update(String(s.bookSourceUrl || '') + '|' + String(s.bookSourceName || '')).digest('hex').slice(0, 8)
  const keep = { bookSourceName: 'keep', bookSourceUrl: 'http://x/', bookSourceType: 1, searchUrl: 'http://x/s?k={{key}}' }
  const drop = { bookSourceName: 'drop', bookSourceUrl: 'http://y/', bookSourceType: 1, searchUrl: 'http://y/s?k={{key}}' }
  const { picked, skipped } = pickSources([keep, drop], [sidOf(keep)])
  assert.equal(picked.length, 1)
  assert.equal(picked[0].bookSourceName, 'keep')
  assert.equal(skipped.notFeatured, 1)
})

await t('pickSources 白名单全不命中时兜底（不让插件变空）', async () => {
  const s = { bookSourceName: 'solo', bookSourceUrl: 'http://z/', bookSourceType: 1, searchUrl: 'http://z/s?k={{key}}' }
  const { picked } = pickSources([s], ['deadbeef'])
  assert.equal(picked.length, 1)
  assert.equal(picked[0].bookSourceName, 'solo')
})

console.log(`\n结果：${pass} 通过，${fail} 失败`)
process.exit(fail ? 1 : 0)
