// 搜索结果磁盘缓存：同 source+关键词+页 10 分钟内只打一次上游（番茄并发敏感、每次 1~2s）。
// 落在 DATA_DIR/.search-cache（容器挂载卷内，随 data 一起备份/持久化，重启后仍可命中）。
// 不常驻内存：命中时读文件；只保留 in-flight Promise 表做并发去重（请求结束即删）。
import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { paths } from './store.js'

const TTL_MS = Number(process.env.SEARCH_CACHE_TTL_MS || 10 * 60 * 1000)
const MAX_FILES = Number(process.env.SEARCH_CACHE_MAX || 500)

export function cacheDir() {
  return path.join(paths.DATA_DIR, '.search-cache')
}

function normalizeKeyword(k) { return String(k || '').trim().replace(/\s+/g, ' ').toLowerCase() }
export function searchCacheKey(source, keyword, page) { return `${source}|${page}|${normalizeKeyword(keyword)}` }

function fileOf(key) {
  return path.join(cacheDir(), crypto.createHash('sha1').update(key).digest('hex').slice(0, 32) + '.json')
}

export async function get(key) {
  const file = fileOf(key)
  try {
    const o = JSON.parse(await fs.readFile(file, 'utf8'))
    if (!o || typeof o.at !== 'number' || !o.result) return null
    if (Date.now() - o.at > TTL_MS) { fs.unlink(file).catch(() => {}); return null }
    // 刷新 mtime（供淘汰排序；失败不影响命中）
    const now = new Date()
    fs.utimes(file, now, now).catch(() => {})
    return o.result
  } catch { return null }
}

export async function set(key, result) {
  const dir = cacheDir()
  const file = fileOf(key)
  try {
    await fs.mkdir(dir, { recursive: true })
    const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp'
    await fs.writeFile(tmp, JSON.stringify({ at: Date.now(), key, result }), 'utf8')
    await fs.rename(tmp, file)
  } catch { return }
  // 超出上限时按 mtime 淘汰最旧（顺带清掉已过期）
  try {
    const names = (await fs.readdir(dir)).filter(n => n.endsWith('.json'))
    if (names.length <= MAX_FILES) return
    const list = await Promise.all(names.map(async n => {
      const p = path.join(dir, n)
      try { const st = await fs.stat(p); return { p, mtime: st.mtimeMs } } catch { return null }
    }))
    const sorted = list.filter(Boolean).sort((a, b) => a.mtime - b.mtime)
    for (const x of sorted.slice(0, sorted.length - MAX_FILES)) await fs.unlink(x.p).catch(() => {})
  } catch {}
}

// 并发去重：同一 key 同时进来的请求共用一个 Promise（请求结束即删，不占常驻内存）
const inflight = new Map()
export function getInflight(key) { return inflight.get(key) || null }
export function setInflight(key, p) {
  inflight.set(key, p)
  p.finally(() => { if (inflight.get(key) === p) inflight.delete(key) }).catch(() => {})
}
