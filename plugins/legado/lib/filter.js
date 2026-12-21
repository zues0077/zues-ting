// legado 源筛选：从 hub 全量书源包里挑出「有声书 + 不需登录 + 非 Java 重依赖」的源。
// 判定标准与用户确认的范围一致（2026-12-17）：
//   1) bookSourceType === 1（有声）
//   2) 不需登录：无 loginUrl、规则里不引用 cookie.、header 无 Authorization/Bearer、注释不含需登录
//   3) 非 Java 重依赖：不含 JavaImporter / Packages.java / javax.crypto / Cipher / MessageDigest

import crypto from 'node:crypto'

const HEAVY_JAVA = /JavaImporter|Packages\.java|javax\.crypto|javax\.script|MessageDigest|Cipher\.getInstance/i

export function isAudioSource(s) {
  return Number(s.bookSourceType) === 1
}

export function needsLogin(s) {
  const t = JSON.stringify(s)
  if (s.loginUrl && String(s.loginUrl).trim()) return true
  if (/cookie\./i.test(t)) return true
  if (/Authorization|Bearer/i.test(String(s.header || ''))) return true
  if (/需登录|需要登录|登录后|请先登录/i.test(String(s.bookSourceComment || ''))) return true
  return false
}

export function heavyJava(s) {
  return HEAVY_JAVA.test(JSON.stringify(s))
}

// 【2026-12-21 实测精选】多关键词低并发跑 search→chapters→audio 全链路，
// 42 个候选源里只有这 4 个能真正拿到音频直链，其余是站点改版/反爬/需登录。
// 只保留实测能听的源，避免搜索慢、探活 yellow、点开听不了。
// sid = sha1(bookSourceUrl + '|' + bookSourceName) 前 8 位，稳定。
const FEATURED_SIDS = [
  '4b37dcd8', // 喜马拉雅
  '23fc0276', // 喜马拉雅（优+）
  'db6ea2eb', // 喜马拉雅
  'e4d29b1d', // 猫耳FM
]

// 从全量书源数组里筛选可用源。featuredSids 可覆盖精选白名单（测试/高级用）。
export function pickSources(all, featuredSids = FEATURED_SIDS) {
  const picked = []
  const skipped = { notAudio: 0, login: 0, heavyJava: 0, noSearch: 0, dup: 0, notFeatured: 0 }
  const seen = new Set()
  for (const s of all || []) {
    if (!isAudioSource(s)) { skipped.notAudio++; continue }
    if (needsLogin(s)) { skipped.login++; continue }
    if (heavyJava(s)) { skipped.heavyJava++; continue }
    if (!String(s.searchUrl || '').trim()) { skipped.noSearch++; continue }
    const key = String(s.bookSourceUrl || '') + '|' + String(s.bookSourceName || '')
    if (seen.has(key)) { skipped.dup++; continue }
    seen.add(key)
    picked.push(s)
  }
  // 精选白名单：命中数 >0 才生效（防止 hub 源变动导致 0 源全废）。
  // 必须在这里算 sid（用源对象），因为 filter.js 不依赖 sync.js 避免循环引用。
  const inFeatured = picked.filter(s => featuredSids.includes(sourceIdOfLocal(s)))
  if (inFeatured.length > 0) {
    skipped.notFeatured = picked.length - inFeatured.length
    return { picked: inFeatured, skipped }
  }
  // 兜底：白名单一个都没命中（hub 源大改版），退回普通筛选，不让插件变空
  return { picked, skipped }
}

// 与 sync.js sourceIdOf 同算法（本地副本，避免 filter→sync 循环依赖）
function sourceIdOfLocal(s) {
  // Node 环境用 crypto；这里用轻量实现需一致，直接引入 node:crypto
  return crypto.createHash('sha1').update(String(s.bookSourceUrl || '') + '|' + String(s.bookSourceName || '')).digest('hex').slice(0, 8)
}

