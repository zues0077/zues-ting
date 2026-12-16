// fanqie 插件「设备生命周期」测试（2026-12-16 实测结论：设备会被上游判死 → 200 空响应；
// 全新设备直接 2 并发必空、先串行预热 1 次后正常；反复换设备会加重风控 → 冷却 + 熔断）。
// 用 mock fetch 验证：① 设备过期主动换新并预热；② 已预热设备不重复预热；
// ③ 空响应同设备只重试一次，换设备后仍失败则熔断、熔断期快速失败不打上游；
// ④ 模块被 reload（带 ?query 重新 import）后仍共用同一份队列/状态（globalThis 单例）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fq-device-'))
process.env.FQ_AUDIO_CACHE_DIR = tmpDir
process.env.FQ_MIN_GAP_MS = '1'
process.env.FQ_JITTER_MS = '0'
process.env.FQ_EMPTY_RETRY_MS = '5'
process.env.FQ_ROTATE_COOLDOWN_MS = '0'
process.env.FQ_CIRCUIT_COOLDOWN_MS = '300'
process.env.FQ_DEVICE_TTL_MS = '60000' // 60s 即判过期（方便构造）
process.env.FQ_WARMUP_DELAY_MS = '1'

const profilePath = path.join(tmpDir, 'device.json')
const oldIso = new Date(Date.now() - 3600 * 1000).toISOString()
fs.writeFileSync(profilePath, JSON.stringify({ deviceId: '111', installId: '222', cdid: 'c', openudid: 'o', reqId: 'r', createdAt: oldIso }))
fs.writeFileSync(path.join(tmpDir, 'device-meta.json'), JSON.stringify({ deviceId: '111', createdAt: Date.parse(oldIso), lastOkAt: Date.parse(oldIso) }))

const realFetch = globalThis.fetch
let mode = { empty: false, active: 0, maxActive: 0, calls: 0, registerCalls: 0, devices: 0 }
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
    mode.devices++
    return new Response(JSON.stringify({ device_id: '99' + mode.devices, install_id: '88' + mode.devices }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  if (u.includes('/reading/bookapi/search/tab/v')) {
    mode.calls++
    mode.active++
    mode.maxActive = Math.max(mode.maxActive, mode.active)
    try {
      await new Promise(r => setTimeout(r, 10))
      if (mode.empty) return new Response('', { status: 200, headers: { 'content-type': 'text/html' } })
      return new Response(searchJSON(), { status: 200, headers: { 'content-type': 'application/json' } })
    } finally { mode.active-- }
  }
  return realFetch(url, init)
}

const plugin = await import('../plugins/fanqie/index.js')
const host = { config: {}, log: { info() {}, warn() {}, error() {} } }
let failed = false
const check = (n, c, x) => { if (c) console.log('  ✓', n); else { console.log('  ✗', n, x ?? ''); failed = true } }
const blockedFiles = () => fs.readdirSync(tmpDir).filter(f => f.startsWith('device.json.blocked'))

try {
  console.log('\n[1] 设备过期 → 主动换新 + 新设备先预热再放业务请求')
  const r1 = await plugin.search('白眉大侠', 1, host)
  check('业务请求成功', r1.books?.length === 1, JSON.stringify(r1))
  check('旧设备被改名丢弃', blockedFiles().length === 1, fs.readdirSync(tmpDir).join(','))
  check('发生 1 次新设备注册', mode.registerCalls === 1, 'registerCalls=' + mode.registerCalls)
  check('上游调用 2 次 = 预热 1 + 业务 1', mode.calls === 2, 'calls=' + mode.calls)

  console.log('\n[2] 已预热设备不重复预热、不重新注册')
  mode.calls = 0
  await plugin.search('白眉大侠', 1, host)
  check('上游只调用 1 次（业务）', mode.calls === 1, 'calls=' + mode.calls)
  check('没有新的注册', mode.registerCalls === 1, 'registerCalls=' + mode.registerCalls)

  console.log('\n[3] 空响应：同设备只重试一次 → 换设备 → 连续失败则熔断 → 熔断期快速失败不打上游')
  mode.empty = true
  mode.calls = 0
  let err = ''
  try { await plugin.search('x', 1, host) } catch (e) { err = e.message }
  check('最终抛错', !!err, err)
  check('空响应场景仍保持串行（最大并发=1）', mode.maxActive === 1, 'maxActive=' + mode.maxActive)
  check('熔断已触发（有 .blocked-* 增加）', blockedFiles().length >= 2, fs.readdirSync(tmpDir).join(','))
  const callsBefore = mode.calls
  let err2 = ''
  try { await plugin.search('y', 1, host) } catch (e) { err2 = e.message }
  check('熔断期返回 503 类错误', /熔断/.test(err2) || /熔断/.test(err), err2 + ' | ' + err)
  check('熔断期不打上游', mode.calls === callsBefore, `calls ${callsBefore} -> ${mode.calls}`)

  console.log('\n[4] reload（?query 重新 import）后共用同一份运行时')
  await new Promise(r => setTimeout(r, 350)) // 等熔断过去
  mode.empty = false
  const rt = globalThis.__fanqieRuntime_v1
  check('运行时挂在 globalThis', !!rt, 'missing')
  const mod2 = await import('../plugins/fanqie/index.js?reload=1')
  check('reload 是不同模块实例', mod2 !== plugin)
  mode.maxActive = 0
  const rs = await Promise.all([plugin.search('a', 1, host), mod2.search('b', 1, host)])
  check('两个模块实例的调用都成功', rs.every(x => x.books?.length === 1), JSON.stringify(rs.map(x => x.books?.length)))
  check('跨模块实例上游最大并发=1', mode.maxActive === 1, 'maxActive=' + mode.maxActive)
  check('仍是同一个运行时对象', globalThis.__fanqieRuntime_v1 === rt, 'runtime replaced')

  console.log('\n[5] shutdown()：reload 后旧实例不再发起上游请求')
  check('导出 shutdown 函数', typeof plugin.shutdown === 'function')
  plugin.shutdown('reload')
  const callsBefore5 = mode.calls
  let err5 = ''
  try { await plugin.search('z', 1, host) } catch (e) { err5 = e.message }
  check('旧实例调用被拒', /已卸载/.test(err5), err5)
  check('旧实例不再打上游', mode.calls === callsBefore5, `calls ${callsBefore5} -> ${mode.calls}`)
  const r5 = await mod2.search('c', 1, host)
  check('新实例照常可用', r5.books?.length === 1, JSON.stringify(r5))
} catch (e) {
  console.error('测试异常', e); failed = true
} finally {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
  console.log('\n结果:', failed ? 'FAILED' : 'ALL_OK')
  process.exit(failed ? 1 : 0)
}
