// 七猫听书插件（MVP：只做真人专辑链 voice_type=3，AI TTS 分支见文末注释，二期再补）
// 来源：hub「七猫·听书[chaogei]」书源 jsLib（7642 字节）+ 本机低频实测三段全通（2026-12-21）
// 签名 = 参数按 key 字典序拼 "k=vk=v..." + 固定 key 取 MD5，无设备注册/无加密/无登录。
// 坑：必须带整套 device header（qm-params + sign），否则 44010102 参数错误。

import crypto from 'node:crypto'

const SEARCH_API = 'https://api-bc.wtzw.com/search/v1/words'
const ALBUM_API = 'https://api-bc.wtzw.com/api/v2/album/detail'
const TOC_API = 'https://api-ks.wtzw.com/api/v1/album/chapter-list'
const PRELOAD_API = 'https://api-ks.wtzw.com/api/v1/album/preload-audio-list'

const QM_KEY = 'd3dGiJc651gSQ8w1'
const IMEI = '2937357107'

// 从 hub 七猫源 header 抠出的真实常量（verify_qimao3.js 实测可用，非动态 token）
const HEADERS = {
  'channel': 'unknown',
  'app-version': '81200',
  'application-id': 'com.kmxs.reader',
  'platform': 'android',
  'reg': '0',
  'is-white': '0',
  'net-env': '4',
  'no-permiss': '0',
  'User-Agent': 'okhttp/4.9.0',
  'qm-params': 'cL75OzT7pKGWG2x14qJQm3GjGzDzGTZ50KGjGzDjmqR7uKU1pKGWG5GjGzk2uz2Tp3U1pKGWG5GjGzk2uz2TpRJwpC7TpqYMGTZ50KGjGz2Qpq-5C5GrDTxEDT4wDhIe0TKUpn45yK7Q4q05C5G5yK7QBlk2BKGWG-U7Gn45yK7D4q2-GTZ5G5w5BlT1pKU7BLUT4qDZp3GWG5GjGSsZBlY2yqn2uzRjGTZ505GjGSD2OED1BlrQmqI5C5GwG5w5OlJUOzD2uq2-GTZ50KGjGSDM4Ck14UJe4lJLp3GWGT95yK7ecC0QuzRLGTZ50e95yK7Uuq2-GTZ54hT50z0epnk2Dq4l0nOnCnGY0e9M0hfL4hD5DN0Upn45yK7EBNGQmqU2m3GWGTKl0hOlDT9UDn0LCnR-D5GjGSuj45UUmqI5C5G56I==',
  'sign': 'bee23b056be4ca0040df33fadc265927',
}

function md5(s) { return crypto.createHash('md5').update(s, 'utf8').digest('hex') }

// 签名串：参数按 key 字典序拼 k=v（无 & 分隔）+ QM_KEY，取 MD5；然后 sign 作为普通参数加入查询串
function signedQuery(params) {
  const o = { ...params }
  const keys = Object.keys(o).sort()
  let s = ''
  for (const k of keys) s += k + '=' + o[k]
  o.sign = md5(s + QM_KEY)
  return Object.keys(o).map(k => k + '=' + encodeURIComponent(o[k])).join('&')
}

function strip(s) {
  return String(s == null ? '' : s).replace(/<[^>]+>/g, '').replace(/&[a-zA-Z#0-9]+;/g, ' ').trim()
}

function checkErr(d, what) {
  if (d && d.errors) throw new Error(what + '失败: ' + String(d.errors.title || d.errors.details || '加载失败'))
}

async function getJson(url, host, retries = 2) {
  const txt = await host.getText(url, { headers: HEADERS, retries })
  let d
  try { d = JSON.parse(txt) } catch { throw new Error('七猫返回非 JSON: ' + url) }
  checkErr(d, '请求')
  return d
}

export async function search(keyword, page, host) {
  const url = SEARCH_API + '?' + signedQuery({ wd: String(keyword), tab: '1', page: String(page || 1), gender: '3', imei_ip: IMEI })
  const d = await getJson(url, host, 3)
  const list = d.data?.books || []
  const books = []
  for (const b of list) {
    if (!b.album_id || String(b.is_audio) !== '1') continue // 只保留音频书（书源规则 [?(@.album_id)] + is_audio）
    books.push({
      // id 带 source 前缀由宿主统一加（见 server.js），这里给裸 album_id 即可
      id: String(b.album_id),
      title: strip(b.title || b.original_title),
      author: strip(b.author),
      cover: String(b.image_link || ''),
      chaptersCount: Number(b.total_num || b.chapter_num || 0),
      description: strip(b.intro),
      // 保留 audio_type 供 chapters() 判断：真人专辑=1
      audioType: String(b.audio_type || ''),
    })
  }
  return { books, total: Number(d.data?.total || books.length) }
}

export async function chapters(bookId, host) {
  // bookId = albumId（宿主已剥掉 qimao: 前缀）
  const albumId = String(bookId || '').trim()
  if (!albumId) throw new Error('七猫章节缺 albumId')

  // 专辑详情：拿到 audio_type / id（book_id），也用于识别真人专辑
  const detailUrl = ALBUM_API + '?' + signedQuery({ album_id: albumId, imei_ip: IMEI })
  await host.sleep(300) // 低频串行，防风控
  const detail = await getJson(detailUrl, host, 3)
  const book = detail.data?.book || {}
  const audioType = String(book.audio_type ?? '')

  // 真人专辑：album/chapter-list 一次返回全部章节（实测 552 集一次给全）
  await host.sleep(300)
  const tocUrl = TOC_API + '?' + signedQuery({ album_id: albumId, source: '4', imei_ip: IMEI })
  const toc = await getJson(tocUrl, host, 3)
  const list = toc.data?.chapter_list || []

  const chapters = []
  for (const c of list) {
    if (!c.id) continue
    chapters.push({
      // 复合 id：albumId|chapterId —— audio() 直接解析，无状态；content_md5 真人专辑链用不到
      id: `${albumId}|${c.id}`,
      title: strip(c.title) || '未命名章节',
      section: chapters.length + 1,
      duration: Number.isFinite(Number(c.duration)) ? Number(c.duration) : 0,
    })
  }
  if (!chapters.length) {
    // 真人专辑无章节：可能是 AI TTS 书（audio_type=2/3），二期补 xiaoshuo.wtzw.com 章节链
    throw new Error(`七猫该书无可播放章节（可能为 AI TTS 音色，暂未支持）: album=${albumId}, audio_type=${audioType}`)
  }
  return { chapters, total: Number(list.length) }
}

export async function audio(chapterId, host) {
  // chapterId = albumId|chapterId
  const parts = String(chapterId).split('|')
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw new Error('七猫章节 id 格式错误: ' + chapterId)
  const [albumId, cid] = parts

  const url = PRELOAD_API + '?' + signedQuery({ album_id: albumId, chapter_ids: cid, imei_ip: IMEI })
  const d = await getJson(url, host, 3)
  const list = d.data?.voice_list || d.data?.chapter_list || []
  const voiceUrl = list[0] && (list[0].voice_url)
  if (!voiceUrl) throw new Error('七猫取链返回空 voice_url（该章可能不可播）: ' + chapterId)

  // 明文 mp3 直链，无需解密；带 device header 便于 CDN 侧校验
  return {
    url: String(voiceUrl),
    headers: { ...HEADERS },
    expiresAt: Date.now() + 2 * 3600 * 1000,
  }
}
