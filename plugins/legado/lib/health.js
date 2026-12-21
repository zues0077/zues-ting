// legado 源动态健康筛选：定期体检每条源（搜索→章节→音频全链路），
// 能出音频的自动上榜、失效的自动下榜，替代写死的 FEATURED_SIDS。
// 职责边界：本模块只管调度/控频/记账/持久化；单源三段探测由 index.js 的 probeSource 提供（注入进来）。
// 设计目标：体验（用户搜索只读缓存、毫秒返回、不触发探测）与安全风控（并发2/间隔300ms/预算180s/熔断）并存。

import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { paths } from '../../../src/store.js'

// ---- 控频参数（阶段1实测校准：能听源3请求约800ms，失败源1请求快速失败，无429/403）----
const CONCURRENCY = 2          // 并发源数，保守
const GAP_MS = 300             // 每次请求之间的最小间隔
const ROUND_BUDGET_MS = 180000 // 单轮总预算 3 分钟，超时即停
const KEYWORD = '评书'         // 体检关键词，代表真实需求
const FAIL_THRESHOLD = 3       // 连续失败 3 次才下榜（防抖动误杀）
const SUCCESS_THRESHOLD = 3    // 连续成功 3 次才上榜（防灌入未验证源）
const CIRCUIT_FAILS = 8        // 连续 8 条源探测异常（非"不能听"而是网络错误）→ 熔断本轮

let running = false
let lastRunAt = 0
let cache = null // { at, sources: { [sid]: {lastCheckAt, ok, failCount, successCount, lastError} } }

function storeFile() { return path.join(paths.DATA_DIR, 'legado-health.json') }
const sleep = ms => new Promise(r => setTimeout(r, ms))

export async function readHealth() {
  if (cache) return cache
  try {
    const j = JSON.parse(await fs.readFile(storeFile(), 'utf8'))
    cache = { at: Number(j.at || 0), sources: (j.sources && typeof j.sources === 'object') ? j.sources : {} }
  } catch {
    cache = { at: 0, sources: {} }
  }
  return cache
}

async function writeHealth(sources) {
  const file = storeFile()
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = path.join(path.dirname(file), `.legado-health.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`)
  await fs.writeFile(tmp, JSON.stringify({ at: Date.now(), sources }), 'utf8')
  await fs.rename(tmp, file)
  cache = { at: Date.now(), sources }
}

// 判定当前健康 sid 集合：
//   上榜 = 最近一次体检成功（successCount>0 且 failCount=0），一轮即生效，新部署不用等36小时；
//   下榜 = 连续失败 FAIL_THRESHOLD 次（防单次网络抖动误杀好源）。
// 返回 Set；若为空，调用方（search）应回退到不按健康过滤（兜底，不让插件变空）。
export function healthySids(health) {
  const out = new Set()
  for (const [sid, rec] of Object.entries(health?.sources || {})) {
    if ((rec.successCount || 0) > 0 && (rec.failCount || 0) < FAIL_THRESHOLD) out.add(sid)
  }
  return out
}

// 对一条源跑体检并更新账本（带连续成功/失败折算）
async function probeAndRecord(s, probeSource, host) {
  const r = await probeSource(s, KEYWORD, host)
  const h = await readHealth()
  const rec = h.sources[s.sid] || { lastCheckAt: 0, ok: false, failCount: 0, successCount: 0, lastError: '' }
  rec.lastCheckAt = Date.now()
  if (r.ok) {
    rec.ok = true
    rec.successCount = (rec.successCount || 0) + 1
    rec.failCount = 0
    rec.lastError = ''
  } else {
    rec.ok = false
    rec.failCount = (rec.failCount || 0) + 1
    rec.successCount = 0
    rec.lastError = String(r.err || '').slice(0, 200)
  }
  h.sources[s.sid] = rec
  await writeHealth(h.sources)
  return { sid: s.sid, name: s.name, ok: r.ok, err: r.err || '', stages: r.stages, failCount: rec.failCount, successCount: rec.successCount }
}

// 跑一轮体检。sources=候选池（全部有声源），probeSource=(s,kw,host)=>{ok,stages,err}，host 注入。
// 并发 CONCURRENCY、间隔 GAP_MS、总预算 ROUND_BUDGET_MS、连续异常熔断。后台异步调用，不阻塞用户请求。
export async function runHealthRound(sources, probeSource, host) {
  if (running) return { running: true }
  running = true
  const start = Date.now()
  const results = []
  const queue = (sources || []).slice()
  let lastReqAt = 0
  let consecErr = 0
  let circuit = false
  try {
    const workers = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
      while (queue.length && Date.now() - start < ROUND_BUDGET_MS && !circuit) {
        const s = queue.shift()
        // 控频：全局请求间隔
        const dt = Date.now() - lastReqAt
        if (dt < GAP_MS) await sleep(GAP_MS - dt)
        lastReqAt = Date.now()
        try {
          const r = await probeAndRecord(s, probeSource, host)
          results.push(r)
          // 熔断只针对"异常"（网络错误/超时），不针对"不能听"（搜索空/无章节/取链失败这些是正常判定）
          const abnormal = /timeout|超时|ETIMEDOUT|ECONN|socket|HTTP 4|HTTP 5/i.test(r.err || '')
          consecErr = abnormal ? consecErr + 1 : 0
          if (consecErr >= CIRCUIT_FAILS) circuit = true
        } catch (e) {
          results.push({ sid: s.sid, name: s.name, ok: false, err: 'probe异常:' + e.message })
          consecErr++
          if (consecErr >= CIRCUIT_FAILS) circuit = true
        }
      }
    })
    await Promise.all(workers)
  } finally {
    running = false
    lastRunAt = Date.now()
  }
  return {
    running: false,
    checked: results.length,
    ok: results.filter(r => r.ok).length,
    failed: results.filter(r => !r.ok).length,
    circuit,
    ms: Date.now() - start,
    healthyCount: healthySids(await readHealth()).size,
    lastRunAt,
  }
}

export async function healthStatus() {
  const h = await readHealth()
  const healthy = healthySids(h)
  return { at: h.at, running, lastRunAt, healthyCount: healthy.size, healthySids: [...healthy], totalTracked: Object.keys(h.sources).length }
}

export function isRunning() { return running }
