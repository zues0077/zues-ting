// 懒人听书插件：三段 API 全部免登录、官方域名直连（2026-12-15 实测通过）
// 坑1：id/sectionId 是 17~18 位长整数，超过 JS 安全整数，必须用字符串，否则串集
// 坑2：取链需要 bookId + section（集序号），不是 sectionId；故章节 id 采用复合格式 sectionId|bookId|section，做到无状态

const SEARCH_API = 'https://shapi.lanrentingshu.com/lrts/cgi/lragent/search'
const MENU_API = 'https://m.lrts.me/ajax/getBookMenu'
const PLAY_API = 'https://m.lrts.me/ajax/getPlayPath'

const M_HEADER = {
  Referer: 'https://m.lrts.me/',
  Origin: 'https://m.lrts.me',
  'X-Requested-With': 'XMLHttpRequest',
}

// 长整数安全化：从 JSON 文本里把大数字字段包成字符串
function bigIntSafeParse(text, fields) {
  let s = text
  for (const f of fields) {
    s = s.replace(new RegExp(`("${f}"\\s*:\\s*)(\\d{15,})`, 'g'), '$1"$2"')
  }
  return JSON.parse(s)
}

// 上游 shapi 搜索不返回集数字段（实测 item 只有 entityId/name/author/announcer/cover/plays/reason/webUrl）。
// 但书名普遍带「（N回）」，实测「单田芳」18 本里 17 本可提取且与详情一致（如 6522 书名 485 回 = 详情 485 集）。
// 仅在正规字段缺失时用书名兜底；提取不到就给 0（不瞎编），前端按 0 不显示角标。
function chaptersCountOf(it) {
  const explicit = Number(it.trackCount || it.count || it.tracks || it.serialCount || it.trackNum || 0)
  if (explicit > 0) return explicit
  const m = String(it.name || '').match(/[（(]?\s*(\d{1,5})\s*[回集部]/)
  const guessed = m ? Number(m[1]) : 0
  return Number.isFinite(guessed) && guessed > 0 ? guessed : 0
}

export async function search(keyword, page, host) {
  const url = `${SEARCH_API}?keyword=${encodeURIComponent(keyword)}&pageSize=20&pageNo=${page}&type=0`
  const txt = await host.getText(url, { retries: 3 })
  const data = bigIntSafeParse(txt, ['entityId', 'announcerId'])
  if (data.apiStatus !== 0) throw new Error('搜索失败: ' + (data.msg || data.apiStatus))
  const items = data.data?.items || []
  const books = items.map(it => ({
    id: String(it.entityId),
    title: it.name || '',
    author: it.author || '',
    cover: it.cover || '',
    narrator: it.announcer || '',
    chaptersCount: chaptersCountOf(it),
    description: it.description || it.intro || '',
  }))
  return { books, total: Number(data.data?.count || books.length) }
}

export async function chapters(bookId, host) {
  // 实测(2026-12-25)：pageSize=20 在 483 重试保护下已稳定（原 10 条/页使 2208 章需 221 次请求、65~79s 超时）
  const PAGE = 20
  const all = []
  let page = 1
  let total = 0
  while (true) {
    const url = `${MENU_API}?bookId=${encodeURIComponent(bookId)}&pageNum=${page}&pageSize=${PAGE}&sortType=0`
    // 483 是业务级风控（HTTP 仍 200），host 的 HTTP 重试不管用，这里单独重试
    let data = null
    for (let attempt = 0; attempt < 4; attempt++) {
      const txt = await host.getText(url, { headers: M_HEADER, retries: 2 })
      data = bigIntSafeParse(txt, ['id', 'sectionId', 'bookId'])
      if (data.apiStatus === 0) break
      if (data.apiStatus === 483) { await host.sleep(600 * (attempt + 1)); continue }
      throw new Error('章节失败: ' + (data.msg || data.apiStatus))
    }
    if (!data || data.apiStatus !== 0) throw new Error('章节请求持续被验证拦截(483): page=' + page)
    // 上游业务状态在 status 字段：0 正常、1 资源已下线（msg 带「资源已下线」）、2 收费未购买。
    // 只判 apiStatus 会把「已下线」当成成功返回空目录，上游 200 但 0 集，前端像卡死一样——必须抛错。
    if (Number(data.status) !== 0) {
      throw new Error(`懒人章节不可用(status=${data.status}${data.msg ? ' ' + data.msg : ''}): book=${bookId}`)
    }
    // 注意：list/sections 在响应顶层，data 为 null
    const list = data.list || []
    total = Number(data.sections || total)
    for (const it of list) {
      const sid = String(it.sectionId || it.id)
      const section = Number(it.section || 0)
      all.push({
        // 复合 id：sectionId|bookId|section —— audio() 直接解析，无状态
        id: `${sid}|${bookId}|${section}`,
        title: it.name || `第${section}集`,
        section,
        duration: Number(it.length || 0),
      })
    }
    if (list.length < PAGE) break
    page++
    if (page > 400) break // 防御：最多 400 页
    await host.sleep(80) // 低频，防风控
  }
  // 去重 + 按集序号升序（上游偶有乱序）
  const seen = new Set()
  const uniq = all.filter(c => { if (seen.has(c.id)) return false; seen.add(c.id); return true })
  uniq.sort((a, b) => a.section - b.section)
  // 对账：缺章超过 2 章说明被限流静默漏章，抛错而不是返回残缺
  if (total && uniq.length < total - 2) {
    throw new Error(`章节对账失败: 取到 ${uniq.length}/${total}，可能被限流`)
  }
  // 空目录一律当失败：正常书至少 1 集，0 集说明书已下线/下架，返回空只会让前端显示「暂无章节」
  // 且 lxserver 不缓存空结果，用户每次点开都要重等一遍上游。
  if (!uniq.length) throw new Error(`懒人该书没有可播放的章节（可能已下线）: book=${bookId}`)
  return { chapters: uniq, total: total || uniq.length }
}

export async function audio(chapterId, host) {
  // chapterId = sectionId|bookId|section
  const parts = String(chapterId).split('|')
  if (parts.length !== 3) throw new Error('懒人章节 id 格式错误: ' + chapterId)
  const [, bookId, section] = parts
  if (!bookId || !section) throw new Error('懒人章节 id 缺 bookId/section')
  const url = `${PLAY_API}?entityId=${encodeURIComponent(bookId)}&entityType=3&opType=1&sections=[${section}]&type=0&id=${encodeURIComponent(bookId)}&section=${section}`
  const txt = await host.getText(url, { headers: M_HEADER, retries: 3 })
  const data = bigIntSafeParse(txt, ['id', 'sectionId'])
  if (data.apiStatus !== 0 || Number(data.status) !== 0 || !data.list?.length) {
    // status：0 正常、1 资源已下线、2 收费章节未购买（msg 会写明）
    const detail = data.msg || `status=${data.status}`
    throw new Error('取链失败: ' + detail)
  }
  const playUrl = data.list[0].path
  if (!playUrl) throw new Error('取链返回空 path')
  return { url: playUrl, headers: { Referer: 'https://m.lrts.me/' }, expiresAt: Date.now() + 24 * 3600 * 1000 }
}
