// legado 源同步：从 hub 拉全量书源包 → 筛出可用有声源 → 落盘 DATA_DIR/legado-sources.json。
// 定时刷新（默认 12 小时）+ 首次启动若本地无缓存则立即拉。
// hub 全量包约 15MB，超过 host 默认 8MB 上限，这里显式放宽 maxBytes。

import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { paths } from '../../../src/store.js'
import { pickSources, basicCandidates } from './filter.js'

const DEFAULT_HUB = '' // hub 地址必须在插件配置里填，不写死内网 IP（隐私）
const DEFAULT_PATH = '/publish/sources-app-legado.json'
const REFRESH_MS = 12 * 3600 * 1000
const MAX_PACKAGE_BYTES = 32 * 1024 * 1024

let timer = null
let syncing = null
let lastSyncAt = 0
let lastError = ''
let cache = null // { at, sources: [{ sid, name, ...full }] }

function storeFile() { return path.join(paths.DATA_DIR, 'legado-sources.json') }
function candidatesFile() { return path.join(paths.DATA_DIR, 'legado-candidates.json') }

// 源标识：bookSourceUrl + name 的短 hash，稳定、可用于 id
export function sourceIdOf(s) {
  const h = crypto.createHash('sha1').update(String(s.bookSourceUrl || '') + '|' + String(s.bookSourceName || '')).digest('hex').slice(0, 8)
  return h
}

function slimForStorage(s) {
  return {
    sid: sourceIdOf(s),
    name: String(s.bookSourceName || '').trim(),
    url: String(s.bookSourceUrl || '').trim(),
    group: String(s.bookSourceGroup || '').trim(),
    type: 1,
    enabled: s.enabled !== false,
    searchUrl: s.searchUrl || '',
    header: s.header || '',
    charset: s.charset || '',
    ruleSearch: s.ruleSearch || {},
    ruleBookInfo: s.ruleBookInfo || {},
    ruleToc: s.ruleToc || {},
    ruleContent: s.ruleContent || {},
    ruleExplore: s.ruleExplore || {},
    exploreUrl: s.exploreUrl || '',
  }
}

export async function readCache() {
  if (cache) return cache
  try {
    const txt = await fs.readFile(storeFile(), 'utf8')
    const j = JSON.parse(txt)
    cache = { at: Number(j.at || 0), sources: Array.isArray(j.sources) ? j.sources : [] }
    return cache
  } catch {
    cache = { at: 0, sources: [] }
    return cache
  }
}

async function writeCache(sources) {
  const file = storeFile()
  const dir = path.dirname(file)
  await fs.mkdir(dir, { recursive: true })
  const tmp = path.join(dir, `.legado-sources.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`)
  const payload = JSON.stringify({ at: Date.now(), count: sources.length, sources })
  await fs.writeFile(tmp, payload, 'utf8')
  await fs.rename(tmp, file)
  cache = { at: Date.now(), sources }
}

let candidateCache = null
export async function readCandidates() {
  if (candidateCache) return candidateCache
  try {
    const j = JSON.parse(await fs.readFile(candidatesFile(), 'utf8'))
    candidateCache = { at: Number(j.at || 0), sources: Array.isArray(j.sources) ? j.sources : [] }
  } catch { candidateCache = { at: 0, sources: [] } }
  return candidateCache
}

async function writeCandidates(sources) {
  const file = candidatesFile()
  const dir = path.dirname(file)
  await fs.mkdir(dir, { recursive: true })
  const tmp = path.join(dir, `.legado-candidates.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`)
  await fs.writeFile(tmp, JSON.stringify({ at: Date.now(), count: sources.length, sources }), 'utf8')
  await fs.rename(tmp, file)
  candidateCache = { at: Date.now(), sources }
}

// 从 hub 拉全量包并筛选落盘。host 需支持 maxBytes 放宽。
export async function syncFromHub(host, { hubUrl, hubPath } = {}) {
  if (syncing) return syncing
  syncing = (async () => {
    const configured = String(hubUrl || host?.config?.hubUrl || '').replace(/\/+$/, '')
    if (!configured) throw new Error('未配置 hubUrl（请在插件配置里填写书源 hub 地址）')
    const base = configured
    const p = hubPath || host?.config?.hubPath || DEFAULT_PATH
    const url = base + p
    try {
      const res = await host.request(url, { retries: 1, timeoutMs: 60000, maxBytes: MAX_PACKAGE_BYTES, followRedirect: true, allowRedirectHosts: true })
      if (res.status < 200 || res.status >= 300) throw new Error('hub HTTP ' + res.status)
      let all
      try { all = JSON.parse(res.buffer.toString('utf8')) } catch { throw new Error('hub 包不是合法 JSON') }
      if (!Array.isArray(all)) throw new Error('hub 包不是数组')
      const { picked, skipped } = pickSources(all)
      const sources = picked.map(slimForStorage)
      // 候选池：基础筛选（不含精选白名单），供动态健康体检覆盖所有可能能听的源
      const candidates = basicCandidates(all).picked.map(slimForStorage)
      // 注册动态白名单：所有源的主域名 + 规则里出现的域名
      registerHosts(host, candidates)
      await writeCache(sources)
      await writeCandidates(candidates)
      lastSyncAt = Date.now()
      lastError = ''
      host.log?.info?.(`legado 同步完成：全量 ${all.length}，有声 ${picked.length}（跳过 非有声${skipped.notAudio}/需登录${skipped.login}/Java重${skipped.heavyJava}/无搜索${skipped.noSearch}/重复${skipped.dup}）`)
      return { ok: true, total: all.length, picked: sources.length, skipped }
    } catch (e) {
      lastError = e.message
      host.log?.warn?.('legado 同步失败: ' + e.message)
      return { ok: false, error: e.message }
    } finally {
      syncing = null
    }
  })()
  return syncing
}

// 把所有源涉及的主机名注册到 host 动态白名单（含子域通配）
export function registerHosts(host, sources) {
  const hosts = new Set()
  for (const s of sources || []) {
    try { hosts.add(new URL(s.url).hostname) } catch {}
    const text = JSON.stringify(s)
    const re = /https?:\/\/([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g
    let m
    while ((m = re.exec(text))) hosts.add(m[1].toLowerCase())
  }
  if (typeof host.allowHosts === 'function') host.allowHosts([...hosts])
}

// 启动定时刷新
export function startSync(host, { intervalMs } = {}) {
  stopSync()
  const ms = Number(intervalMs) || Number(host?.config?.refreshHours) * 3600 * 1000 || REFRESH_MS
  const tick = () => { syncFromHub(host).catch(() => {}) }
  timer = setInterval(tick, ms)
  if (timer.unref) timer.unref()
  return () => stopSync()
}

export function stopSync() {
  if (timer) { clearInterval(timer); timer = null }
}

export function syncState() {
  return { lastSyncAt, lastError }
}
