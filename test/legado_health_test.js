// legado 动态健康筛选单测：上下榜/滞后/兜底、记账、候选池筛选
// 跑法：node test/legado_health_test.js
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs/promises'
import os from 'node:os'

// 隔离 DATA_DIR（health.js/sync.js 用 paths.DATA_DIR）
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'legado-health-'))
process.env.DATA_DIR = tmp

const { healthySids } = await import('../plugins/legado/lib/health.js')
const { basicCandidates, pickSources } = await import('../plugins/legado/lib/filter.js')

let pass = 0, fail = 0
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ✓', name) }
  catch (e) { fail++; console.log('  ✗', name, '→', e.message) }
}

console.log('\n[1] healthySids 上下榜 / 滞后 / 兜底')

await t('最近一次成功即上榜（一轮生效）', () => {
  const h = { sources: {
    a: { successCount: 1, failCount: 0 },
    b: { successCount: 3, failCount: 0 },
  } }
  const s = healthySids(h)
  assert.equal(s.has('a'), true)
  assert.equal(s.has('b'), true)
})

await t('连续失败3次下榜', () => {
  const h = { sources: {
    a: { successCount: 5, failCount: 0 },
    b: { successCount: 5, failCount: 2 },
    c: { successCount: 5, failCount: 3 },
  } }
  const s = healthySids(h)
  assert.equal(s.has('a'), true)
  assert.equal(s.has('b'), true)  // 失败2次还未下榜
  assert.equal(s.has('c'), false) // 失败3次下榜
})

await t('成功与失败互斥（成功时failCount应为0）', () => {
  const h = { sources: { a: { successCount: 3, failCount: 3 } } }
  assert.equal(healthySids(h).has('a'), false)
})

await t('空账本返回空集合（调用方据此兜底）', () => {
  assert.equal(healthySids({ sources: {} }).size, 0)
  assert.equal(healthySids(null).size, 0)
})

console.log('\n[2] basicCandidates 候选池筛选')

const mk = (name, url, extra = {}) => ({ bookSourceName: name, bookSourceUrl: url, bookSourceType: 1, searchUrl: 'http://x/s?k={{key}}', ...extra })

await t('保留有声免登录非Java源', () => {
  const { picked } = basicCandidates([mk('a', 'http://a/'), mk('b', 'http://b/')])
  assert.equal(picked.length, 2)
})

await t('排除非有声/需登录/Java重/无搜索/重复', () => {
  const all = [
    mk('a', 'http://a/'),
    { ...mk('video', 'http://v/'), bookSourceType: 0 },
    mk('login', 'http://l/', { loginUrl: 'http://l/login' }),
    mk('java', 'http://j/', { ruleSearch: { bookList: 'JavaImporter(x)' } }),
    mk('nosearch', 'http://n/', { searchUrl: '' }),
    mk('a', 'http://a/'), // 重复
  ]
  const { picked, skipped } = basicCandidates(all)
  assert.equal(picked.length, 1)
  assert.equal(skipped.notAudio, 1)
  assert.equal(skipped.login, 1)
  assert.equal(skipped.heavyJava, 1)
  assert.equal(skipped.noSearch, 1)
  assert.equal(skipped.dup, 1)
})

await t('pickSources 兼容旧调用（等价基础筛选）', () => {
  const all = [mk('a', 'http://a/'), mk('b', 'http://b/')]
  assert.equal(pickSources(all).picked.length, 2)
})

await fs.rm(tmp, { recursive: true, force: true })
console.log(`\n结果：${pass} 通过，${fail} 失败`)
process.exit(fail ? 1 : 0)
