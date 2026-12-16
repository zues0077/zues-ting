// 博看听书插件（bookan）：免登录、零签名、不挑 UA，三段全通（2026-12-16/17 实测）
// 链路：搜索 es.bookan.com.cn/api/v3/voice/book（或关键字命中别名 → 分类书单 api.bookan.com.cn/voice/book/list）
//       → 章节 api.bookan.com.cn/voice/album/units（num 上限 200，必须带 order=1）
//       → 取链直接用章节项自带的 file（http://audio.bookan.com.cn/...m4a 升 https，206 audio/mp4a-latm，AAC-LC）
// 坑1：搜索按书名/作者子串匹配，很弱（白眉大侠/单田芳/郭德纲→0）；用「关键词→分类书单」别名兜底（评书/相声→1319 等）
// 坑2：搜索无结果/超窗不给 code，而是 {status:40011} 或 {errorCode:40001/40007/40011}（HTTP 仍 200）→ 当空结果，不抛错
// 坑3：搜索可达窗口只有前 100 条（pageNum×limitNum≤100）；limitNum=20 时最多 5 页，深页直接空结果短路
// 坑4：分类书单 num 上限 50；album/units 必须显式 order=1（不传或 order=0 返回空数组）
// 坑5：章节 id 不能含冒号（宿主按第一个冒号拆 source），用 unitId|albumId|seq（seq=order=1 里的 1 起序号）；
//       audio() 先用 page=seq&num=1&order=1 精确取（与 num=200 列表同位置，1 次小请求），核对 id 不符再翻页按 id 找
// 坑6：章节 file 是 http://，统一升 https（实测 https 同样 206）；音频免费无付费字段，全部可播

const SEARCH_API = 'https://es.bookan.com.cn/api/v3/voice/book'
const CATALOG_API = 'https://api.bookan.com.cn/voice/book/list'
const UNITS_API = 'https://api.bookan.com.cn/voice/album/units'

const DEFAULT_INSTANCE_ID = '25304' // 匿名可用；可用插件配置 instanceId 覆盖
const SEARCH_LIMIT = 20 // 实测 limitNum≤100；20 与网关其它源一致
const SEARCH_MAX_PAGE = Math.floor(100 / SEARCH_LIMIT) // 5：上游只在 pageNum×limitNum≤100 内有数据
const CATALOG_NUM = 30 // 实测分类书单 num 上限 50
const UNITS_PAGE_SIZE = 200 // 实测 album/units num 上限 200
const MAX_UNIT_PAGES = 200 // 防御：2 万集
const MIN_GAP_MS = 180 // 上游低频串行（防风控）
const AUDIO_CACHE_TTL = 10 * 60 * 1000

// 上游「无结果」形状标记（无 code 字段；HTTP 200）
const EMPTY_MARKERS = new Set(['40001', '40007', '40011'])

// 关键词 → 分类书单 id（上游没有分类列表接口，只能硬编码；括号内为实测 total，2026-12-17）
const CATEGORY_ALIAS = {
  '评书': '1319', '相声': '1319', '相声评书': '1319', '曲艺': '1319', // 1319 相声评书 208
  '故事会': '1303', // 545
  '儿童文学': '1304', // 560
  '少年读物': '1305', // 270
  '文艺少年': '1306', // 216
  '青春励志': '1307', // 261
  '育儿心经': '1309', // 30
  '心理哲学': '1310', // 192
  '历史小说': '1312', // 420
  '国学经典': '1320', // 291
}

// 低频串行：所有上游请求排队 + 最小间隔（防限流）
let queueTail = Promise.resolve()
let lastUpstreamAt = 0
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
function enqueue(fn) {
  const run = queueTail.then(async () => {
    const wait = lastUpstreamAt + MIN_GAP_MS - Date.now()
    if (wait > 0) await sleep(wait)
    try { return await fn() } finally { lastUpstreamAt = Date.now() }
  })
  queueTail = run.catch(() => {})
  return run
}

function instanceOf(host) {
  return String(host?.config?.instanceId || DEFAULT_INSTANCE_ID)
}
function toHttps(u) {
  return u ? String(u).replace(/^http:\/\//i, 'https://') : ''
}
function unitsUrl(albumId, page, num) {
  return `${UNITS_API}?album_id=${encodeURIComponent(albumId)}&page=${page}&num=${num}&order=1`
}
function getJsonSerial(host, url) {
  return enqueue(() => host.getJson(url, { retries: 2, timeoutMs: 15000 }))
}

// 上游无结果形状：{data:null, errorCode:'未查询到相关资源', status:40011} / {data:[], errorCode:40001}（均无 code 字段）
function isNoResultShape(d) {
  if (!d || typeof d !== 'object') return false
  if (d.code === 0) return false
  if (EMPTY_MARKERS.has(String(d.status ?? ''))) return true // 40011 等
  if (EMPTY_MARKERS.has(String(d.errorCode ?? ''))) return true // 40001/40007 等
  // 上游无 code 字段的其它「errorCode 说明」形状也按空结果处理（不抛错）；带 data 正常列表的不算
  if (d.code === undefined && d.errorCode !== undefined) return true
  return false
}

function mapBooks(list) {
  return (Array.isArray(list) ? list : [])
    .filter(x => x && x.id != null && x.name)
    .map(x => ({
      id: String(x.id),
      title: x.name || '',
      author: (x.extra && x.extra.author) || '',
      cover: toHttps(x.cover),
      narrator: '',
      chaptersCount: Number(x.total || 0),
      description: x.intro || '',
    }))
}

export async function search(keyword, page, host) {
  const kw = String(keyword ?? '').trim()
  const p = Math.max(1, Math.floor(Number(page) || 1))
  if (!kw) return { books: [], total: 0 }
  const catId = CATEGORY_ALIAS[kw]
  if (catId) return searchCatalog(catId, p, host)
  if (p > SEARCH_MAX_PAGE) return { books: [], total: 0 } // 超出上游可达窗口，别白打请求

  const inst = instanceOf(host)
  const url = `${SEARCH_API}?instanceId=${encodeURIComponent(inst)}&keyword=${encodeURIComponent(kw)}&pageNum=${p}&limitNum=${SEARCH_LIMIT}`
  const d = await getJsonSerial(host, url)
  if (isNoResultShape(d)) return { books: [], total: 0 }
  if (d?.code !== 0) throw new Error('博看搜索返回异常: ' + JSON.stringify(d).slice(0, 120))
  const dd = d.data || {}
  const books = mapBooks(dd.list)
  return { books, total: Number(dd.total ?? books.length) }
}

// 分类书单（别名命中时）：字段结构与原生的 list 一致
async function searchCatalog(categoryId, page, host) {
  const inst = instanceOf(host)
  const url = `${CATALOG_API}?instance_id=${encodeURIComponent(inst)}&category_id=${encodeURIComponent(categoryId)}&page=${page}&num=${CATALOG_NUM}`
  const d = await getJsonSerial(host, url)
  if (isNoResultShape(d)) return { books: [], total: 0 }
  if (d?.code !== 0) throw new Error(`博看分类书单失败(${categoryId}): ${d?.msg || d?.code || '返回异常'}`)
  const dd = d.data || {}
  const books = mapBooks(dd.list)
  return { books, total: Number(dd.total ?? books.length) }
}

export async function chapters(bookId, host) {
  const albumId = String(bookId ?? '')
  if (!/^\d+$/.test(albumId)) throw new Error('博看专辑 id 应为数字: ' + albumId)

  const all = []
  const seen = new Set()
  let total = 0
  for (let page = 1; page <= MAX_UNIT_PAGES; page++) {
    const d = await getJsonSerial(host, unitsUrl(albumId, page, UNITS_PAGE_SIZE))
    if (d?.code !== 0) throw new Error(`博看章节失败(${d?.msg || d?.code || '返回异常'}): album=${albumId}`)
    const dd = d.data || {}
    const list = Array.isArray(dd.list) ? dd.list : []
    total = Number(dd.total || total) || total
    for (let i = 0; i < list.length; i++) {
      const u = list[i]
      if (!u || u.id == null) continue
      const uid = String(u.id)
      if (seen.has(uid)) continue
      seen.add(uid)
      const seq = (page - 1) * UNITS_PAGE_SIZE + i + 1 // 与下游 page=seq&num=1 的取法对齐（未过滤前的原始序号）
      all.push({
        id: `${uid}|${albumId}|${seq}`,
        title: u.title || `第${seq}集`,
        section: seq,
        duration: Number(u.duration || 0),
        free: !!u.file,
      })
    }
    if (list.length < UNITS_PAGE_SIZE) break
    if (total && all.length >= total) break
  }
  if (!all.length) throw new Error('博看该专辑暂无章节: album=' + albumId)
  // 对账：缺章超过 2 章说明上游翻页异常/下架，抛错而不是返回残缺目录
  if (total && all.length < total - 2) throw new Error(`博看章节对账失败: 取到 ${all.length}/${total} album=${albumId}`)
  return { chapters: all, total: total || all.length }
}

// 回退：按 unit id 逐页（num=200）找（只在 seq 位置对不上时用）
async function findUnitById(albumId, unitId, host) {
  for (let page = 1; page <= MAX_UNIT_PAGES; page++) {
    const d = await getJsonSerial(host, unitsUrl(albumId, page, UNITS_PAGE_SIZE))
    if (d?.code !== 0) throw new Error(`博看回退查集失败(${d?.msg || d?.code || '返回异常'}): album=${albumId}`)
    const list = d.data?.list || []
    const hit = list.find(u => u && u.id != null && String(u.id) === unitId)
    if (hit) return hit
    const total = Number(d.data?.total || 0)
    if (list.length < UNITS_PAGE_SIZE) break
    if (total && page * UNITS_PAGE_SIZE >= total) break
  }
  return null
}

export async function audio(chapterId, host) {
  const raw = String(chapterId ?? '')
  const parts = raw.split('|')
  if (parts.length !== 3) throw new Error('博看章节 id 格式错误(应为 unitId|albumId|seq): ' + raw)
  const [unitId, albumId, seqRaw] = parts
  const seq = Number(seqRaw)
  if (!/^\d+$/.test(unitId) || !/^\d+$/.test(albumId) || !/^\d+$/.test(seqRaw) || seq < 1) {
    throw new Error('博看章节 id 字段非法: ' + raw)
  }

  const cacheKey = 'bookan:audio:' + raw
  const cached = host.cache?.get?.(cacheKey)
  if (cached?.url) return { url: cached.url, headers: {}, expiresAt: null }

  // 首选：按 seq 精确取（page=seq&num=1 与 num=200 列表同位置）
  let unit = null
  const d = await getJsonSerial(host, unitsUrl(albumId, seq, 1))
  if (d?.code !== 0) throw new Error(`博看取链失败(${d?.msg || d?.code || '返回异常'}): album=${albumId} seq=${seq}`)
  const first = (d.data?.list || [])[0]
  if (first && first.id != null && String(first.id) === unitId) unit = first
  // 回退：目录变动导致位置偏移时，按 id 翻页找
  if (!unit) unit = await findUnitById(albumId, unitId, host)
  if (!unit) throw new Error(`博看未找到该集（可能已下架）: ${raw}`)
  if (!unit.file) throw new Error(`博看该集无音频文件（可能已下架）: ${raw}`)

  const url = toHttps(unit.file)
  host.cache?.set?.(cacheKey, { url }, AUDIO_CACHE_TTL)
  // file 直链稳定不签名：expiresAt 给 null（前端/播放器不触发提前重取）
  return { url, headers: {}, expiresAt: null }
}
