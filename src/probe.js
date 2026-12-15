// 插件有效性检测：search -> chapters -> audio 全链路探活。
// 分级 green/yellow/red，连续失败阈值2，软失败折算，串行单轮，结果持久化。
import { makeHost } from './host.js'
import * as store from './store.js'
import { makePluginLog } from './logger.js'

const FAIL_THRESHOLD = 3
const SOFT_PROMOTE_AFTER = 3
const DEFAULT_TIMEOUT_MS = 20000
const ROUND_BUDGET_MS = 180000

let running = false
let queue = new Set()
let lastRunAt = 0

// 单插件全链路探测，返回 {status, stages, error}
async function probeOne(rec) {
  const { manifest, impl } = rec
  const host = makeHost(manifest.id, manifest, { config: {} })
  host.log = makePluginLog(manifest.id)
  const stages = {}
  const kw = (manifest.probe?.keywords || ['有声书'])[0]
  const timeoutMs = manifest.probe?.timeoutMs || DEFAULT_TIMEOUT_MS

  const timed = async (name, fn) => {
    const t = Date.now()
    try {
      const v = await Promise.race([
        fn(),
        new Promise((_, rej) => setTimeout(() => rej(new Error('探活超时')), timeoutMs)),
      ])
      stages[name] = { ok: true, ms: Date.now() - t, count: v?.count }
      return v
    } catch (e) {
      stages[name] = { ok: false, ms: Date.now() - t, error: e.message }
      throw e
    }
  }

  try {
    const s = await timed('search', async () => {
      const r = await impl.search(kw, 1, host)
      const books = r.books || []
      if (!books.length) throw new Error('搜索无结果')
      return { count: books.length, book: books[0] }
    })
    // 有样本章节时跳过全量 chapters（重插件抓数百集太慢且易风控），直接用样本测取链
    const sample = manifest.probe?.sampleChapterId
    let audioChapterId
    if (sample) {
      stages.chapters = { ok: true, ms: 0, count: 0, skipped: true }
      audioChapterId = sample
    } else {
      const c = await timed('chapters', async () => {
        const r = await impl.chapters(s.book.id, host)
        const chs = r.chapters || []
        if (!chs.length) throw new Error('无章节')
        return { count: chs.length, chapter: chs[0] }
      })
      audioChapterId = c.chapter.id
    }
    await timed('audio', async () => {
      const r = await impl.audio(audioChapterId, host)
      // 插件可返回 CDN 直链（url）或本地解密缓存文件（localFile，由宿主 /audio/stream 直出）
      const okUrl = typeof r?.url === 'string' && /^https?:\/\//.test(r.url)
      const okLocal = typeof r?.localFile === 'string' && r.localFile.length > 0
      if (!okUrl && !okLocal) throw new Error('音频直链无效')
      return { count: 1 }
    })
    return { status: 'green', stages, error: '' }
  } catch (e) {
    // 搜索成功但后续失败 = yellow；搜索本身失败 = red（由调用方按连续次数升级）
    const soft = stages.search?.ok && (!stages.chapters?.ok || !stages.audio?.ok)
    return { status: soft ? 'yellow' : 'red', stages, error: e.message }
  }
}

// 对某一轮结果更新账本（带连续失败/软失败折算）
async function record(id, result) {
  await store.update('plugin-probe-status.json', cur => {
    const p = cur.plugins[id] || { status: 'unknown', failCount: 0, softCount: 0, lastCheckAt: 0, lastOkAt: 0, lastError: '', autoDisabled: false, stages: {} }
    p.lastCheckAt = Date.now()
    p.stages = result.stages
    if (result.status === 'green') {
      p.status = 'green'; p.failCount = 0; p.softCount = 0; p.lastOkAt = Date.now(); p.lastError = ''; p.autoDisabled = false
    } else if (result.status === 'yellow') {
      p.softCount = (p.softCount || 0) + 1
      p.status = 'yellow'
      p.lastError = result.error
      if (p.softCount >= SOFT_PROMOTE_AFTER) { p.failCount = (p.failCount || 0) + 1; p.softCount = 0 }
    } else {
      p.failCount = (p.failCount || 0) + 1
      p.status = p.failCount >= FAIL_THRESHOLD ? 'red' : 'yellow'
      p.lastError = result.error
    }
    cur.plugins[id] = p
    return cur
  })
}

// 单插件探活（对外）
export async function probePlugin(registry, id) {
  const rec = registry.get(id)
  if (!rec) return { error: '插件未启用或未找到', id }
  const result = await probeOne(rec)
  await record(id, result)
  return { id, ...result }
}

// 全量探活：3秒窗口合并、串行、预算控制
export async function probeAll(registry, ids = null) {
  const targets = ids || registry.list().map(p => p.id)
  for (const id of targets) queue.add(id)
  if (running) return { running: true, queued: [...queue] }
  running = true
  const results = []
  const start = Date.now()
  try {
    while (queue.size && Date.now() - start < ROUND_BUDGET_MS) {
      const id = queue.values().next().value
      queue.delete(id)
      if (!registry.get(id)) continue
      try { results.push(await probePlugin(registry, id)) }
      catch (e) { results.push({ id, status: 'red', error: e.message }) }
    }
  } finally {
    running = false
    lastRunAt = Date.now()
  }
  return { running: false, results, lastRunAt }
}

export async function status(detail = false) {
  const d = await store.read('plugin-probe-status.json')
  const summary = { green: 0, yellow: 0, red: 0, unknown: 0 }
  const items = Object.entries(d.plugins).map(([id, p]) => {
    summary[p.status] = (summary[p.status] || 0) + 1
    const base = { id, status: p.status, failCount: p.failCount, lastCheckAt: p.lastCheckAt, lastOkAt: p.lastOkAt, lastError: p.lastError }
    return detail ? { ...base, stages: p.stages } : base
  })
  return { running, lastRunAt, summary, items }
}
