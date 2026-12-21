// legado 源筛选：从 hub 全量书源包里挑出「有声书 + 不需登录 + 非 Java 重依赖」的源。
// 判定标准与用户确认的范围一致（2026-12-17）：
//   1) bookSourceType === 1（有声）
//   2) 不需登录：无 loginUrl、规则里不引用 cookie.、header 无 Authorization/Bearer、注释不含需登录
//   3) 非 Java 重依赖：不含 JavaImporter / Packages.java / javax.crypto / Cipher / MessageDigest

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

// 基础筛选：有声 + 免登录 + 非 Java 重 + 有搜索 + 去重。不做精选白名单。
// 这是体检的候选池（体检要覆盖所有可能能听的源，不只当前健康的）。
export function basicCandidates(all) {
  const picked = []
  const skipped = { notAudio: 0, login: 0, heavyJava: 0, noSearch: 0, dup: 0 }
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
  return { picked, skipped }
}

// 从全量书源数组里筛选可用源（兼容旧调用：等价于基础筛选）
export function pickSources(all) {
  return basicCandidates(all)
}
