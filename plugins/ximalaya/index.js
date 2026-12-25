// 喜马拉雅插件（ximalaya）：只做「免费可播」——搜索默认只出免费专辑，章节只留免费集，取链走签名链（任意浏览器 UA 可播）
// 链路：搜索 search.ximalaya.com/front/v1（移动端接口，避开 www 网页风控）
//       → 章节 mobile.ximalaya.com/mobile/others/ca/album/track/{albumId}/true/{page}/{size}（size 上限 200）
//       → 取链 www.ximalaya.com/mobile-playpage/track/v3/baseInfo/{ts}（AES-128-ECB 密文 → a.xmcdn.com 签名链）
// 坑1：CDN 明文链 aod.cos.tx.xmcdn.com 对 Android Chrome UA 返回 403（桌面/无 UA 才 206）→ 不能直接返回章节里的 playUrl64，
//      必须走 baseInfo 解出的 a.xmcdn.com 签名链（实测 Android Chrome / 桌面 / 无 UA 都 206）
// 坑2：baseInfo 对桌面 Chrome UA 或 device=android 返回 ret:1001「系统繁忙」→ 必须用移动 UA 且 device=web
// 坑3：免费/付费不能信字段名：免费专辑里偶有 isPaid=true 且无 playUrl64；付费专辑里也有 isPaid=true 带直链的试听整集。
//      本插件口径=只留 !isPaid && playUrl64；audio() 再用 baseInfo 的 isPaid/isAuthorized/sampleDuration 二次把关
// 坑4：章节末页可能混入 type=32 的推广条且计入 totalCount → 过滤
// 坑5：搜索 rows>100 或深翻页返回 HTTP 200 + {"reason":"UnableSearchOfBigRows"} → 当无结果处理

import crypto from 'node:crypto'

const SEARCH_API = 'https://search.ximalaya.com/front/v1'
const CHAPTERS_API = 'https://mobile.ximalaya.com/mobile/others/ca/album/track/'
const BASEINFO_API = 'https://www.ximalaya.com/mobile-playpage/track/v3/baseInfo/'

// 移动 UA：搜索/章节不限 UA，但 baseInfo 用桌面 Chrome UA 会 ret:1001，统一用安卓 UA
const UA_MOBILE = 'Mozilla/5.0 (Linux; Android 9; SM-G960F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/80.0.3987.132 Mobile Safari/537.36'
const H_MOBILE = { 'User-Agent': UA_MOBILE }

const SEARCH_ROWS = 30
const SEARCH_MAX_PAGE = 20 // 深页会被上游「UnableSearchOfBigRows」拦；见坑5
const CHAPTER_PAGE_SIZE = 200 // 实测上限 200（传 500 被归一成 200）
const MAX_CHAPTER_PAGES = 100 // 防御：200*100=2万集
const PROMO_TYPE = 32 // 推广条
const BASEINFO_KEY = 'aaad3e4fd540b0f79dca95606e72bf93' // 公开的 baseInfo playUrlList 解密 key（32 hex = AES-128）
const AUDIO_CACHE_TTL = 10 * 60 * 1000
const AUDIO_EXPIRES_TTL = 30 * 60 * 1000 // 签名 URL 实际有效期未实测，保守 30 分钟（前端到期前 60s 自动重取）

// 低频串行：所有上游请求排队 + 最小间隔 250ms（防触发风控；搜索本身已有网关 10 分钟磁盘缓存兜底）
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

function fixCover(u) {
  if (!u) return ''
  return String(u).replace(/^http:\/\//, 'https://')
}

function isBigRows(data) {
  return data && data.reason === 'UnableSearchOfBigRows'
}

export async function search(keyword, page, host) {
  const p = Math.max(1, Math.floor(Number(page) || 1))
  if (p > SEARCH_MAX_PAGE) return { books: [], total: 0 }
  // 只出免费专辑（paidFilter=true）：实测 is_paid=0 全可播；config 可覆盖为 false（保留付费专辑，章节段仍会过滤）
  const paidFilter = host.config?.paidFilter === false ? 'false' : 'true'
  const url = `${SEARCH_API}?core=album&kw=${encodeURIComponent(keyword || '')}&page=${p}&rows=${SEARCH_ROWS}`
    + `&spellchecker=true&condition=relation&device=android&version=9.0.75&paidFilter=${paidFilter}`
  const data = await enqueue(() => host.getJson(url, { headers: H_MOBILE, retries: 2, timeoutMs: 12000 }))
  if (isBigRows(data)) return { books: [], total: 0 }
  const resp = data?.response
  if (!resp) throw new Error('喜马拉雅搜索返回异常: ' + JSON.stringify(data).slice(0, 120))
  const docs = resp.docs || []
  const books = docs.map(d => ({
    id: String(d.id),
    title: d.title || '',
    author: '',
    cover: fixCover(d.cover_path),
    narrator: d.nickname || '',
    chaptersCount: Number(d.tracks || 0),
    description: d.intro || '',
  })).filter(b => /^\d+$/.test(b.id) && b.title)
  return { books, total: Number(resp.numFound ?? books.length) }
}

export async function chapters(bookId, host) {
  const albumId = String(bookId)
  if (!/^\d+$/.test(albumId)) throw new Error('喜马拉雅专辑 id 应为数字: ' + albumId)
  const all = []
  let total = 0
  let paidHits = 0
  let checkedTracks = 0
  let maxPage = 1
  let page = 1
  while (true) {
    const url = `${CHAPTERS_API}${albumId}/true/${page}/${CHAPTER_PAGE_SIZE}`
    const data = await enqueue(() => host.getJson(url, { headers: H_MOBILE, retries: 2, timeoutMs: 12000 }))
    if (data?.ret !== 0) {
      // ret=76：数据不存在（专辑下架/ID 错）
      throw new Error(`喜马拉雅章节失败(ret=${data?.ret}): ${data?.msg || '未知错误'} album=${albumId}`)
    }
    const tr = data.tracks || {}
    const list = tr.list || []
    total = Number(tr.totalCount || total)
    maxPage = Number(tr.maxPageId || maxPage)
    for (const t of list) {
      if (t.type === PROMO_TYPE) continue // 推广条
      // 过滤 <90s 的「片头/预告/宣传」等试听性短章，不作为正文集
      if (Number(t.duration || 0) > 0 && Number(t.duration) < 90 && /片头|预告|宣传|trailer/i.test(String(t.title || ''))) continue
      // 只留免费可播集：isPaid=true 的付费/试听集一律剔除；playUrl64 为空的不可播也剔除
      if (t.isPaid || !t.playUrl64) { paidHits++; checkedTracks++; continue }
      checkedTracks++
      // 与 audio() 的 baseInfo 口径对齐：audio() 会拒 isAuthorized!==true / sampleDuration>0 / _preview_，
      // 目录层不同步剔除就会出现「整本标 free、逐集取链失败或只给试听」的矛盾。
      if (Number(t.sampleDuration || 0) > 0 || /_preview_/i.test(String(t.playUrl64))) continue
      if (t.isAuthorized === false) continue
      all.push({
        id: String(t.trackId),
        title: t.title || `第${all.length + 1}集`,
        section: all.length + 1,
        duration: Number(t.duration || 0),
        free: true,
      })
    }
    if (page >= maxPage || list.length < CHAPTER_PAGE_SIZE) break
    page++
    if (page > MAX_CHAPTER_PAGES) break
  }
  // 去重保序
  const seen = new Set()
  const uniq = all.filter(c => { if (seen.has(c.id)) return false; seen.add(c.id); return true })
  // 付费整本保守判据：前 10+ 章中 >=60% 为付费/试听不可免费时，视为付费专辑，拒绝展示「全免费」误导
  if (checkedTracks >= 10 && paidHits / checkedTracks >= 0.6) {
    throw new Error(`喜马拉雅专辑疑似付费/仅试听（前 ${checkedTracks} 章中 ${paidHits} 章受限），不提供免费章节: album=${albumId}`)
  }
  if (!uniq.length) throw new Error(`喜马拉雅该书没有可免费播放的章节（可能为付费专辑）: album=${albumId} total=${total}`)
  return { chapters: uniq, total: uniq.length }
}

// playUrlList 档位优先级：M4A_64 体积/兼容平衡 → MP3_64 → 其余按序
const QUALITY_ORDER = ['M4A_64', 'MP3_64', 'M4A_24', 'MP3_32', 'AAC_24']
function pickPlayUrl(list) {
  return list
    .filter(x => x && x.url)
    .slice()
    .sort((a, b) => {
      const ia = QUALITY_ORDER.indexOf(a.type), ib = QUALITY_ORDER.indexOf(b.type)
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)
    })[0] || null
}

function decryptUrl(url, host) {
  return host.crypto.aesEcbDecrypt(url, Buffer.from(BASEINFO_KEY, 'hex'), 'base64url', 'utf8')
}

export async function audio(chapterId, host) {
  const trackId = String(chapterId)
  if (!/^\d+$/.test(trackId)) throw new Error('喜马拉雅章节 id 应为数字: ' + trackId)

  const cacheKey = 'ximalaya:audio:' + trackId
  const cached = host.cache?.get?.(cacheKey)
  if (cached?.url) return { url: cached.url, headers: {}, expiresAt: cached.expiresAt }

  const url = `${BASEINFO_API}${Date.now()}?device=web&trackId=${trackId}&trackQualityLevel=1`
  const data = await enqueue(() => host.getJson(url, { headers: H_MOBILE, retries: 2, timeoutMs: 12000 }))
  if (data?.ret !== 0) throw new Error(`喜马拉雅取链失败(ret=${data?.ret}): ${data?.msg || '未知错误'} track=${trackId}`)
  const ti = data.trackInfo || {}
  if (!ti.trackId) throw new Error('喜马拉雅取链返回缺 trackInfo: track=' + trackId)
  // 二次把关：只放可播放的免费整集（付费/试听片段一律拒绝）
  if (ti.isPaid) throw new Error('喜马拉雅付费集不可播: track=' + trackId)
  if (ti.isAuthorized !== true || Number(ti.sampleDuration || 0) > 0) {
    throw new Error(`喜马拉雅该集不可播（未授权或仅试听）: track=${trackId} sampleDuration=${ti.sampleDuration ?? '-'}`)
  }
  const picked = pickPlayUrl(ti.playUrlList || [])
  if (!picked) throw new Error('喜马拉雅未返回可用的播放档位: track=' + trackId)
  let playUrl = ''
  try { playUrl = decryptUrl(picked.url, host) } catch (e) { throw new Error('喜马拉雅取链解密失败: ' + e.message) }
  if (!/^https?:\/\//.test(playUrl)) throw new Error('喜马拉雅取链解密结果不是 URL: ' + playUrl.slice(0, 60))
  if (/_preview_/i.test(playUrl)) throw new Error('喜马拉雅该集只有试听片段，不可播: track=' + trackId)

  // 预检签名 URL 真的可播（Range 少量字节，返回 200/206 才算成功；不信任签名即有效）
  const res = await host.request(playUrl, { headers: { Range: 'bytes=0-63' }, retries: 1, timeoutMs: 12000 })
  if (res.status !== 200 && res.status !== 206) {
    throw new Error(`喜马拉雅音频直链不可用 HTTP ${res.status}: track=${trackId}`)
  }

  const expiresAt = Date.now() + AUDIO_EXPIRES_TTL
  host.cache?.set?.(cacheKey, { url: playUrl, expiresAt }, AUDIO_CACHE_TTL)
  return { url: playUrl, headers: {}, expiresAt }
}
