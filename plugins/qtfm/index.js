// 蜻蜓FM 插件（qtfm）：免登录三段接口，2026-12-15 实测全通
// 链路：搜索 search.qtfm.cn/v3/search → 专辑 i.qtfm.cn/capi/v3/channel/{id}（取 v 版本哈希）
//       → 章节 i.qtfm.cn/capi/channel/{id}/programs/{v}（分页 100 上限）
//       → 取链 audio.qtfm.cn/audiostream/redirect/{cid}/{pid}?...&t=<ms>&sign=<hmac-md5(path+query)>
// 坑1：v（版本哈希）会随时间变（同日两次实测值不同），必须每次从频道信息取，不能硬编码
// 坑2：取链签名是对「路径+查询串」做 HMAC-MD5（不含 host、不含 &sign），缺 sign → 403
// 坑3：签名 URL 自己 302 到带 auth_key 的 CDN m4a；CDN 是明文 MP4 音频（Range 206 audio/mpeg）
// 坑4：付费集签链后直接 401「用户未购买」；isfree 字段只在付费频道存在（免费频道无该字段）
// 坑5：搜索 include=channel_ondemand 才是纯专辑（include=channel/all 会混单集）
// 章节 id 复合格式：channelId|programId|seq（audio() 无状态解析，seq 仅兜底展示）

import crypto from 'node:crypto'

const SEARCH_API = 'https://search.qtfm.cn/v3/search'
const CHANNEL_API = 'https://i.qtfm.cn/capi/v3/channel/'
const PROGRAMS_API = 'https://i.qtfm.cn/capi/channel/'
const AUDIO_HOST = 'https://audio.qtfm.cn'

// 取链签名 secret（官方前端硬编码桥接值，实测可用）
const AUDIO_SECRET = '7l8CZ)SgZgM_bkrw'

const H_SEARCH = { Referer: 'https://www.qtfm.cn/', Accept: 'application/json, text/plain, */*' }
const H_CHANNEL = id => ({ Referer: `https://www.qtfm.cn/channels/${id}/`, Accept: 'application/json, text/plain, */*' })
const H_AUDIO = { Referer: 'https://www.qtfm.cn/' }

// 蜻蜓封面形如 http://pic.qtfm.cn/xxx.jpg!200：升级 HTTPS 便于浏览器直连（实测 https 200 image/jpeg）
function fixCover(u) {
  if (!u) return ''
  return String(u).replace(/^http:\/\//, 'https://')
}

// 取链：对 path+query 做 HMAC-MD5，t 用毫秒时间戳现取（不硬编码过期 token）
function buildAudioUrl(channelId, programId) {
  const cid = String(channelId)
  const pid = String(programId)
  const t = Date.now()
  const path = `/audiostream/redirect/${cid}/${pid}?access_token=&device_id=MOBILESITE&qingting_id=&t=${t}`
  const sign = crypto.createHmac('md5', AUDIO_SECRET).update(path).digest('hex')
  return `${AUDIO_HOST}${path}&sign=${sign}`
}

export async function search(keyword, page, host) {
  const p = Math.max(1, Number(page) || 1)
  const url = `${SEARCH_API}?categoryid=0&k=${encodeURIComponent(keyword)}&page=${p}&pagesize=20&include=channel_ondemand`
  const data = await host.getJson(url, { headers: H_SEARCH, retries: 2 })
  if (data.errcode !== 0) throw new Error('蜻蜓搜索失败: ' + (data.errmsg || data.errcode))
  const docs = data.data?.data?.docs || []
  const books = docs
    .filter(d => String(d.type || '').includes('channel'))
    .map(d => ({
      id: String(d.id),
      title: d.title || '',
      author: '',
      cover: fixCover(d.cover),
      narrator: d.podcaster || '',
      chaptersCount: Number(d.program_count || 0),
      description: d.description || '',
    }))
    .filter(b => b.id && b.title)
  return { books, total: Number(data.data?.data?.numFound || books.length) }
}

export async function chapters(bookId, host) {
  const cid = String(bookId)
  if (!/^\d+$/.test(cid)) throw new Error('蜻蜓专辑 id 应为数字: ' + cid)
  // 每次现取 v（版本哈希会变），频道不存在/下架时报错
  let info
  try {
    info = await host.getJson(`${CHANNEL_API}${cid}`, { headers: H_CHANNEL(cid), retries: 2 })
  } catch (e) {
    throw new Error(`蜻蜓专辑信息获取失败(${cid}): ` + e.message)
  }
  const ch = info.data || {}
  const v = ch.v
  if (!v) throw new Error('蜻蜓频道信息缺 v（频道不存在或已下架）: ' + cid)
  const totalCount = Number(ch.program_count || 0)
  const PAGE = 100 // 实测上限 100（>100 会被归一化）
  const all = []
  let page = 1
  let total = totalCount
  while (true) {
    const url = `${PROGRAMS_API}${cid}/programs/${encodeURIComponent(v)}?curpage=${page}&pagesize=${PAGE}&order=asc`
    // 分页偶发失败 → 单独重试（host 的 HTTP 重试只管网络错，业务空响应这里补）
    let data = null
    let lastErr = null
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const r = await host.getJson(url, { headers: H_CHANNEL(cid), retries: 2 })
        if (r?.data?.programs) { data = r.data; break }
        lastErr = new Error('返回缺 programs')
      } catch (e) { lastErr = e }
      await host.sleep(400 * (attempt + 1))
    }
    if (!data) throw new Error('蜻蜓章节分页失败: page=' + page + ' ' + (lastErr?.message || ''))
    const ps = data.programs || []
    total = Number(data.total || total)
    for (const p of ps) {
      all.push({
        // 复合 id：channelId|programId|seq
        id: `${cid}|${p.id}|${all.length + 1}`,
        title: p.title || `第${all.length + 1}集`,
        section: all.length + 1,
        duration: Number(p.duration || 0), // 秒
        // 付费集实测形态：无 isfree 字段、带 fee>0（或 isfree===false）；免费集有 isfree:true 且无 fee
        free: p.isfree !== false && !(Number(p.fee) > 0),
      })
    }
    if (ps.length < PAGE || (total && all.length >= total)) break
    page++
    if (page > 400) break // 防御：最多 400 页
    await host.sleep(180) // 低频，防风控
  }
  // 去重 + 保序（curpage 顺序即集序）
  const seen = new Set()
  const uniq = all.filter(c => { if (seen.has(c.id)) return false; seen.add(c.id); return true })
  // 对账：total 可能含已下架集；缺章 > 2 抛错防静默漏页
  if (total && uniq.length < total - 2) throw new Error(`章节对账失败: 取到 ${uniq.length}/${total}，可能被限流/下架`)
  return { chapters: uniq, total: total || uniq.length }
}

export async function audio(chapterId, host) {
  const parts = String(chapterId).split('|')
  if (parts.length < 2) throw new Error('蜻蜓章节 id 格式错误: ' + chapterId)
  const cid = parts[0]
  const pid = parts[1]
  if (!cid || !pid) throw new Error('蜻蜓章节 id 缺 channelId/programId')
  // 现取现签：每次重新算 t+sign（CDN auth_key 有时效），不缓存、不落盘
  const url = buildAudioUrl(cid, pid)
  // 预检签名 URL：付费集/下架集在此返回 401/403，给出明确错误而不是把死链当成功
  const res = await host.request(url, { headers: H_AUDIO, retries: 2 })
  if (res.status === 401 || res.status === 403 || res.status === 404) {
    let msg = ''
    try { msg = res.buffer.toString('utf8').slice(0, 160) } catch {}
    throw new Error(`蜻蜓取链被拒 HTTP ${res.status}（付费集或已下架）${msg ? ': ' + msg : ''}`)
  }
  return {
    url,
    headers: { ...H_AUDIO },
    expiresAt: Date.now() + 3600 * 1000, // 签名 URL 有效；CDN auth_key 由蜻蜓侧定时，保守按 1 小时
  }
}
