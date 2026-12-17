// 荔枝FM 插件（lizhi）：免登录三段接口（2026-12-16 实测，2026-12-17 复核）
// 建模：「一个主播 = 一本书」——荔枝没有专辑概念，只能拿主播（jockeyId）的声音列表当章节。
// 链路：搜索 m.lizhi.fm/vodapi/search/voice（按 userInfo.userId 聚合成书，只保留有 trackUrl 的免费集）
//       → 章节 m.lizhi.fm/vodapi/user/{jockeyId}?pageNo&pageSize=200（过滤无 trackUrl、按 createTime 升序）
//       → 取链 m.lizhi.fm/vodapi/voice/info/{voiceId} 的 trackUrl（明文 *_hd.mp3）
//
// 坑1（最重要）：UA 是硬门槛。m.lizhi.fm 接口与 cdn5.lizhi.fm 音频 CDN 对「常见浏览器 UA」返回 403
//      （无 UA 时接口返回 567 HTML 页、CDN 403）。实测 okhttp/4.10.0 稳定 200/206，
//      所以插件所有上游请求统一显式带 UA=okhttp/4.10.0，audio() 返回 headers 让宿主 /audio/proxy 回源也带同一 UA。
// 坑2：免费/付费靠 trackUrl 判断：免费集 {accessPermission:2,accessType:0} 带 trackUrl；
//      付费/会员集 {accessPermission:4,accessType:2} 无 trackUrl（payProperty 带 price）。没有 trackUrl 的一律过滤。
// 坑3：搜索分页是「有状态」的：必须把上一页返回的 receiptData 传回给 page=N 才会换批；裸 page=2 与 page=1 完全相同。
//      所以 page>1 时从第 1 页顺链重放取 receiptData（每页 rc 缓存在 host.cache，10 分钟，重复翻页不再打上游）。
// 坑4：搜索无 total 字段；每页 15~20 条；不同页之间有重复，需按 voiceId 去重。
// 坑5：audio 的音频 URL 走 voice/info（权威且可判付费），不按 createTime 推日期路径——
//      实测 128 条样本里存在路径日期与 createTime 不一致、文件名 id 与 voiceId 不同的条目，推导不可靠。
// 坑6：trackUrl 是 http://cdn5.lizhi.fm/...，升级 https 同样 206；CDN 支持 Range 206 与 HEAD。

const SEARCH_API = 'https://m.lizhi.fm/vodapi/search/voice'
const USER_API = 'https://m.lizhi.fm/vodapi/user/'
const VOICE_INFO_API = 'https://m.lizhi.fm/vodapi/voice/info/'

// 所有上游请求统一带这个 UA（见坑1）；缺少或换成浏览器 UA 会 403
const UA_OK = 'okhttp/4.10.0'
const H_OK = { 'User-Agent': UA_OK }
const DEVICE_ID = 'h5-b6ef91a9-3dbb-c716-1fdd-43ba08851150'

const CHAPTER_PAGE_SIZE = 200 // 实测 pageSize 可到 1000，200 时单页 ~1.5s 较平衡
const MAX_CHAPTER_PAGES = 20 // 防御：200*20=4000 集；大主播翻太多会超时
const MAX_SEARCH_PAGE = 10 // 搜索顺链重放成本随页数线性增长，限制深页
const RC_TTL_MS = 10 * 60 * 1000
const AUDIO_CACHE_TTL_MS = 10 * 60 * 1000
const AUDIO_EXPIRES_TTL_MS = 24 * 3600 * 1000
const AUDIO_PREFLIGHT_TIMEOUT_MS = 12000

// 低频串行：所有上游请求排队 + 最小间隔 250ms（防触发风控；搜索另有网关 10 分钟磁盘缓存兜底）
const MIN_GAP_MS = 250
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

// 免费集判定：有 trackUrl 且不是 accessPermission=4（付费/会员）
function isFreeVoice(item) {
  const pp = item?.voicePlayProperty || {}
  const acc = pp.playAccessProperty?.accessPermission
  return !!pp.trackUrl && acc !== 4
}

// 封面统一 https（cdnimg*.gzlzfm.com 支持 https；http 在 https 页面会被拦）
function fixCover(u) {
  if (!u) return ''
  return String(u).replace(/^http:\/\//, 'https://')
}

function normalizeKeyword(k) {
  return String(k || '').trim().replace(/\s+/g, ' ').toLowerCase()
}

// 取一页搜索结果：返回 { items, rc }
async function fetchSearchPage(keyword, page, rc, host) {
  const url = `${SEARCH_API}?deviceId=${encodeURIComponent(DEVICE_ID)}&keywords=${encodeURIComponent(keyword)}&page=${page}&receiptData=${encodeURIComponent(rc || '')}`
  const data = await enqueue(() => host.getJson(url, { headers: H_OK, retries: 2, timeoutMs: 12000 }))
  if (data?.code !== 0) throw new Error(`荔枝搜索失败(code=${data?.code}): ${data?.msg || ''}`)
  const items = Array.isArray(data.data) ? data.data : []
  return { items, rc: String(data.receiptData || '') }
}

// 顺链拿到第 page 页需要的 receiptData：返回 { rc, items }（items 仅当该页已在缓存时可能为空，不依赖）
async function ensureReceiptForPage(keyword, targetPage, host) {
  const kwKey = normalizeKeyword(keyword)
  let rc = ''
  for (let p = 1; p < targetPage; p++) {
    const cached = host.cache?.get?.(`lz:rc:${kwKey}:${p}`)
    if (cached && typeof cached.rc === 'string') { rc = cached.rc; continue }
    const r = await fetchSearchPage(keyword, p, rc, host)
    host.cache?.set?.(`lz:rc:${kwKey}:${p}`, { rc: r.rc }, RC_TTL_MS)
    rc = r.rc
  }
  return rc
}

export async function search(keyword, page, host) {
  const kw = String(keyword || '').trim()
  if (!kw) return { books: [], total: 0 }
  const p = Math.max(1, Math.floor(Number(page) || 1))
  if (p > MAX_SEARCH_PAGE) return { books: [], total: 0 }

  const rc = await ensureReceiptForPage(kw, p, host)
  const { items, rc: nextRc } = await fetchSearchPage(kw, p, rc, host)
  host.cache?.set?.(`lz:rc:${normalizeKeyword(kw)}:${p}`, { rc: nextRc }, RC_TTL_MS)

  // 按主播聚合：一个主播 = 一本书（只保留至少一条免费集的主播，避免点开全是付费集）。
  // 关键修正：搜索上游没有可靠的「主播节目总数」字段（userInfo.audioNum 实测恒为 0，顶层无 total）。
  // 旧实现把「本搜索页去重后的免费集数（1~3 条）」当 chaptersCount，与详情实际数百集严重不符，属误导。
  // 既然拿不到真实总数，就置 0 —— 前端按 0 不显示集数角标，不展示错误数字。真实集数在 chapters() 里翻页现取。
  const byJockey = new Map()
  for (const it of items) {
    if (!isFreeVoice(it)) continue
    const vi = it.voiceInfo || {}
    const ui = it.userInfo || {}
    const jockey = String(ui.userId || vi.jockeyId || '')
    if (!/^\d+$/.test(jockey)) continue
    if (!byJockey.has(jockey)) {
      byJockey.set(jockey, {
        id: jockey,
        title: ui.name || vi.name || `主播${jockey}`,
        author: '',
        cover: fixCover(ui.photo || vi.imageUrl || ''),
        narrator: ui.name || '',
        chaptersCount: 0, // 上游无可靠总数，不显示角标（详见上方注释）
        description: '',
      })
    }
  }
  const books = [...byJockey.values()]
  // 没有 total 字段：用本页聚合出的书籍数当 total（够前端展示）
  return { books, total: books.length }
}

function jockeyOf(bookId) {
  // bookId 可能带 '|voiceId' 前缀（从章节 id 误传的兼容），取第一段
  const id = String(bookId || '').split('|')[0].trim()
  if (!/^\d+$/.test(id)) throw new Error('荔枝主播 id 应为数字: ' + bookId)
  return id
}

export async function chapters(bookId, host) {
  const jockeyId = jockeyOf(bookId)
  const all = []
  const seen = new Set()
  let page = 1
  let truncated = false
  while (true) {
    const url = `${USER_API}${jockeyId}?pageNo=${page}&pageSize=${CHAPTER_PAGE_SIZE}`
    const data = await enqueue(() => host.getJson(url, { headers: H_OK, retries: 2, timeoutMs: 15000 }))
    if (data?.code !== 0) throw new Error(`荔枝章节失败(code=${data?.code}): ${data?.msg || ''} book=${jockeyId}`)
    const list = Array.isArray(data.data) ? data.data : []
    for (const it of list) {
      if (!isFreeVoice(it)) continue
      const vi = it.voiceInfo || {}
      const voiceId = String(vi.voiceId || '')
      if (!voiceId || seen.has(voiceId)) continue
      seen.add(voiceId)
      all.push({
        // 复合 id：jockeyId|voiceId —— audio() 无状态解析，注意不能含冒号（网关按第一个冒号拆 source）
        id: `${jockeyId}|${voiceId}`,
        title: vi.name || `第${all.length + 1}集`,
        section: 0, // 下面按时间升序后统一重编号
        duration: Number(vi.duration || 0),
        free: true,
        _ct: Number(vi.createTime || 0),
      })
    }
    if (list.length < CHAPTER_PAGE_SIZE) break // 该主播到底（本接口没有 total）
    page++
    if (page > MAX_CHAPTER_PAGES) { truncated = true; break }
  }
  // 主播列表是新→旧（createTime 降序），翻完之后按时间升序重排，集序才和用户听书顺序一致
  all.sort((a, b) => (a._ct - b._ct) || String(a.id).localeCompare(String(b.id)))
  const chapters = all.map(({ _ct, ...c }, i) => ({ ...c, section: i + 1 }))
  if (!chapters.length) throw new Error(`荔枝主播没有可免费播放的集（可能全为付费/会员内容）: book=${jockeyId}`)
  if (truncated) host.log?.warn?.(`荔枝主播 ${jockeyId} 集数超过上限 ${CHAPTER_PAGE_SIZE * MAX_CHAPTER_PAGES}，已截断`)
  return { chapters, total: chapters.length }
}

export async function audio(chapterId, host) {
  // chapterId = jockeyId|voiceId
  const parts = String(chapterId).split('|')
  const voiceId = parts.length >= 2 ? parts[1] : parts[0]
  if (!/^\d+$/.test(voiceId || '')) throw new Error('荔枝章节 id 格式错误（应为 jockeyId|voiceId）: ' + chapterId)

  const cacheKey = 'lz:audio:' + voiceId
  const cached = host.cache?.get?.(cacheKey)
  if (cached?.url) return { url: cached.url, headers: { ...H_OK }, proxy: true, expiresAt: cached.expiresAt }

  // 走 voice/info 拿权威 trackUrl（顺带判付费）；不按 createTime 推路径（见坑5）
  const url = `${VOICE_INFO_API}${voiceId}`
  const data = await enqueue(() => host.getJson(url, { headers: H_OK, retries: 2, timeoutMs: 12000 }))
  if (data?.code !== 0) throw new Error(`荔枝取链失败(code=${data?.code}): ${data?.msg || '未知错误'} voice=${voiceId}`)
  const uv = data?.data?.userVoice || {}
  const pp = uv.voicePlayProperty || {}
  if (!isFreeVoice(uv)) {
    const acc = pp.playAccessProperty?.accessPermission
    const price = data?.data?.payProperty?.price
    throw new Error(`荔枝该集为付费/会员内容，不可播: voice=${voiceId} accessPermission=${acc ?? '-'}${price ? ' price=' + price : ''}`)
  }
  // 升级 https（cdn5.lizhi.fm https 实测同样 206）
  const playUrl = String(pp.trackUrl).replace(/^http:\/\//, 'https://')
  if (!/^https:\/\//.test(playUrl)) throw new Error('荔枝 trackUrl 非法: ' + String(pp.trackUrl).slice(0, 80))

  // Range 预检：CDN 只认 okhttp UA，确认能 200/206 才返回，避免把死链交给播放器
  const res = await enqueue(() => host.request(playUrl, { headers: { ...H_OK, Range: 'bytes=0-1023' }, retries: 1, timeoutMs: AUDIO_PREFLIGHT_TIMEOUT_MS }))
  if (res.status !== 200 && res.status !== 206) {
    throw new Error(`荔枝音频直链不可用 HTTP ${res.status}（可能被 CDN 拒绝或已下架）: voice=${voiceId}`)
  }

  const expiresAt = Date.now() + AUDIO_EXPIRES_TTL_MS
  host.cache?.set?.(cacheKey, { url: playUrl, expiresAt }, AUDIO_CACHE_TTL_MS)
  // headers 给宿主 /audio/proxy 回源时带同一 okhttp UA；proxy:true 让 /audio 响应附带 proxyUrl
  return { url: playUrl, headers: { ...H_OK }, proxy: true, expiresAt }
}
