// fanqie 插件限流重试测试（2026-12-16 实测：同刻 ≥2 并发上游 → HTTP200 空响应/非JSON；同设备 1~2s 即恢复）。
// 用 mock fetch 验证三件事：① 空响应后同设备退避重试成功，不换设备、不重新注册；② 并发调用在上游严格串行；③ 真失败照常抛出。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fq-retry-'))
process.env.FQ_AUDIO_CACHE_DIR = tmpDir
process.env.FQ_MIN_GAP_MS = '5' // 测试中缩短节流间隔

const profilePath = path.join(tmpDir, 'device.json')
fs.writeFileSync(profilePath, JSON.stringify({ deviceId: '111', installId: '222', cdid: 'c', openudid: 'o', reqId: 'r' }))

const realFetch = globalThis.fetch
let mode = { failNext: 0, active: 0, maxActive: 0, calls: 0, registerCalls: 0, bizError: false }
function searchJSON() {
  return JSON.stringify({
    code: 0,
    data: { search_tabs: [{ tab_type: 2, data: [{ book_data: [{ book_id: '7644855976213875737', book_name: '白眉大侠', author: '单田芳' }] }] }] },
  })
}
globalThis.fetch = async (url, init) => {
  const u = String(url)
  if (u.includes('device_register')) {
    mode.registerCalls++
    return new Response(JSON.stringify({ device_id: '999', install_id: '888' }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  if (u.includes('/reading/bookapi/search/tab/v')) {
    mode.calls++
    mode.active++
    mode.maxActive = Math.max(mode.maxActive, mode.active)
    try {
      await new Promise(r => setTimeout(r, 30)) // 模拟上游耗时
      if (mode.bizError) return new Response(JSON.stringify({ code: 500, message: 'boom' }), { status: 200, headers: { 'content-type': 'application/json' } })
      if (mode.failNext > 0) {
        mode.failNext--
        return new Response('', { status: 200, headers: { 'content-type': 'text/html' } }) // 风控空响应
      }
      return new Response(searchJSON(), { status: 200, headers: { 'content-type': 'application/json' } })
    } finally { mode.active-- }
  }
  return realFetch(url, init)
}

const plugin = await import('../plugins/fanqie/index.js')
const host = { config: {}, log: { info() {}, warn() {}, error() {} } }
let failed = false
const check = (n, c, x) => { if (c) console.log('  ✓', n); else { console.log('  ✗', n, x ?? ''); failed = true } }

try {
  console.log('\n[1] 风控空响应 → 同设备退避重试成功，不换设备')
  mode.failNext = 1
  const t0 = Date.now()
  const r = await plugin.search('白眉大侠', 1, host)
  const ms = Date.now() - t0
  check('搜索最终成功', r.books?.length === 1 && r.books[0].title === '白眉大侠', JSON.stringify(r))
  check('退避后重试（>=1000ms）', ms >= 1000, `elapsed=${ms}`)
  check('设备文件未改名（无 .blocked-*）', !fs.readdirSync(tmpDir).some(f => f.startsWith('device.json.blocked')), fs.readdirSync(tmpDir).join(','))
  check('未重新注册设备', mode.registerCalls === 0, 'registerCalls=' + mode.registerCalls)

  console.log('\n[2] 并发调用在上游严格串行')
  mode.maxActive = 0; mode.calls = 0
  const rs = await Promise.all(['a', 'b'].map(w => plugin.search(w, 1, host)))
  check('两个并发调用都成功', rs.every(x => x.books?.length === 1), JSON.stringify(rs.map(x => x.books?.length)))
  check('上游最大并发=1', mode.maxActive === 1, 'maxActive=' + mode.maxActive)

  console.log('\n[3] 非限流错误照常抛出（不重试）')
  mode.bizError = true
  mode.calls = 0
  let err = ''
  try { await plugin.search('x', 1, host) } catch (e) { err = e.message }
  mode.bizError = false
  check('业务错误直接抛出', /boom|code=500/.test(err), err)
  check('业务错误不重试（只调 1 次）', mode.calls === 1, 'calls=' + mode.calls)
} catch (e) {
  console.error('测试异常', e); failed = true
} finally {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
  console.log('\n结果:', failed ? 'FAILED' : 'ALL_OK')
  process.exit(failed ? 1 : 0)
}
