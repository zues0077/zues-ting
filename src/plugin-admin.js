// 插件管理后台逻辑：配置读写(脱敏/加密) + GitHub 更新检查/应用
import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import * as store from './store.js'
import { encrypt, decrypt, mask, isEncrypted } from './crypto-store.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const PLUGINS_DIR = path.join(ROOT, 'plugins')
const REPO = process.env.PLUGIN_REPO || 'zues0077/zues-ting'
const BRANCH = process.env.PLUGIN_BRANCH || 'main'
const TOKEN = process.env.GITHUB_TOKEN || ''

// ---------- 配置管理 ----------
// 读取插件的 configSchema（可选）
export async function getSchema(id) {
  try {
    const m = JSON.parse(await fs.readFile(path.join(PLUGINS_DIR, id, 'manifest.json'), 'utf8'))
    return m.configSchema || { type: 'object', properties: {} }
  } catch { return { type: 'object', properties: {} } }
}

// 返回脱敏配置：敏感字段(sensitive/x-encrypted)显示为掩码
export async function getConfig(id) {
  const schema = await getSchema(id)
  const cfgs = await store.read('plugin-configs.enc.json')
  const raw = cfgs.plugins?.[id] || {}
  const out = {}
  for (const [k, v] of Object.entries(raw)) {
    const prop = schema.properties?.[k] || {}
    const sensitive = prop['x-encrypted'] || prop.format === 'secret' || prop.format === 'password'
    out[k] = sensitive ? mask(await decrypt(v, id).catch(() => v)) : v
  }
  return { schema, config: out }
}

// 保存配置：敏感字段加密；收到掩码占位则保留旧值
export async function saveConfig(id, values) {
  const schema = await getSchema(id)
  const sensitiveKeys = Object.entries(schema.properties || {})
    .filter(([, p]) => p['x-encrypted'] || p.format === 'secret' || p.format === 'password')
    .map(([k]) => k)
  const old = (await store.read('plugin-configs.enc.json')).plugins?.[id] || {}
  const merged = { ...old }
  for (const [k, v] of Object.entries(values || {})) {
    if (sensitiveKeys.includes(k)) {
      if (typeof v === 'string' && v.includes('****')) continue // 占位，保留旧密文
      if (v === '') { delete merged[k]; continue }
      merged[k] = await encrypt(v, id)
    } else {
      merged[k] = v
    }
  }
  await store.update('plugin-configs.enc.json', cur => { cur.plugins[id] = merged; return cur })
  return getConfig(id)
}

// ---------- GitHub 更新 ----------
const API = 'https://api.github.com'

async function gh(apiPath, { raw = false } = {}) {
  const headers = {
    Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'zues-ting-plugin-manager',
  }
  // 有 token 就带（私有库/更高限流），没有则匿名访问公开库
  if (TOKEN) headers.Authorization = `Bearer ${TOKEN}`
  const r = await fetch(`${API}/repos/${REPO}${apiPath}`, {
    headers,
    signal: AbortSignal.timeout(30000),
  })
  if (!r.ok) throw new Error(`GitHub ${r.status}: ${(await r.text()).slice(0, 200)}`)
  return raw ? r.text() : r.json()
}

async function remotePluginFiles() {
  // 用 Trees API 一次拿 plugins/ 子树，避免逐目录请求
  const tree = await gh(`/git/trees/${encodeURIComponent(BRANCH)}?recursive=1`)
  const files = {}
  for (const item of tree.tree || []) {
    if (item.type !== 'blob' || !item.path.startsWith('plugins/')) continue
    const rest = item.path.slice('plugins/'.length)
    const slash = rest.indexOf('/')
    if (slash <= 0) continue // 只要 plugins/<id>/<file>（含子目录）
    const id = rest.slice(0, slash)
    if (id.startsWith('.')) continue // 本地更新临时/备份目录不入库
    const rel = rest.slice(slash + 1)
    ;(files[id] ||= {})[rel] = item.sha
  }
  return files
}

// 计算本地文件内容的 git blob sha（与 GitHub Trees API 的 sha 同算法）
function gitBlobSha(buf) {
  const hash = crypto.createHash('sha1')
  hash.update(`blob ${buf.length}\0`)
  hash.update(buf)
  return hash.digest('hex')
}

// 递归列插件目录下所有文件（相对路径，统一用 / 分隔），跳过隐藏目录/文件
async function walkPluginFiles(dir, prefix = '', out = []) {
  let entries = []
  try { entries = await fs.readdir(dir, { withFileTypes: true }) } catch { return out }
  for (const ent of entries) {
    if (ent.name.startsWith('.')) continue // 含 .cache / .fanqie.update-* / .bak-*
    const rel = prefix ? `${prefix}/${ent.name}` : ent.name
    if (ent.isDirectory()) await walkPluginFiles(path.join(dir, ent.name), rel, out)
    else if (ent.isFile()) out.push(rel)
  }
  return out
}

// 本地插件文件基线：现算 sha，账本为空/首次检查也准确
async function localPluginFiles() {
  const files = {}
  let ids = []
  try { ids = (await fs.readdir(PLUGINS_DIR, { withFileTypes: true }))
    .filter(d => d.isDirectory() && !d.name.startsWith('.')).map(d => d.name) } catch {}
  for (const id of ids) {
    for (const rel of await walkPluginFiles(path.join(PLUGINS_DIR, id))) {
      try {
        const buf = await fs.readFile(path.join(PLUGINS_DIR, id, ...rel.split('/')))
        ;(files[id] ||= {})[rel] = gitBlobSha(buf)
      } catch {}
    }
  }
  return files
}

// 检查更新：本地文件现算 sha 与远端比对，只比对不下载。
// 返回每个插件 added/modified/deleted + 版本
export async function checkUpdates() {
  const remote = await remotePluginFiles()
  const local = await localPluginFiles()
  const ledger = await store.read('plugin-updates.json')
  const changes = {}
  for (const [id, files] of Object.entries(remote)) {
    const base = local[id] || {}
    const added = Object.keys(files).filter(f => !base[f])
    const modified = Object.keys(files).filter(f => base[f] && base[f] !== files[f])
    const deleted = Object.keys(base).filter(f => !files[f])
    if (added.length || modified.length || deleted.length) {
      let version = ''
      try {
        const mf = JSON.parse(await gh(`/contents/plugins/${id}/manifest.json?ref=${encodeURIComponent(BRANCH)}`, { raw: true }))
        version = mf.version || ''
      } catch {}
      changes[id] = { added, modified, deleted, version, remoteFiles: files }
    }
  }
  // 账本仅留痕（上次检查时间/仓库），比对一律以本地现算为准
  await store.update('plugin-updates.json', cur => { cur.repo = REPO; cur.branch = BRANCH; cur.lastCheckedAt = Date.now(); return cur })
  return { repo: REPO, branch: BRANCH, changes }
}

// 应用单个插件更新
export async function applyUpdate(id, { registry, probeFn } = {}) {
  const check = await checkUpdates()
  const plan = check.changes[id]
  if (!plan) return { id, ok: true, message: '已是最新' }

  const dir = path.join(PLUGINS_DIR, id)
  const tmpDir = path.join(PLUGINS_DIR, `.${id}.update-${Date.now()}`)
  const bakDir = path.join(PLUGINS_DIR, `.${id}.bak-${Date.now()}`)
  await fs.mkdir(tmpDir, { recursive: true })
  try {
    // 下载所有远端文件到临时目录（支持嵌套子目录：逐段编码保留 /）
    for (const name of Object.keys(plan.remoteFiles)) {
      const encPath = name.split('/').map(encodeURIComponent).join('/')
      const content = await gh(`/contents/plugins/${id}/${encPath}?ref=${encodeURIComponent(BRANCH)}`, { raw: true })
      const dest = path.join(tmpDir, ...name.split('/'))
      await fs.mkdir(path.dirname(dest), { recursive: true })
      await fs.writeFile(dest, content)
    }
    // 校验 manifest.id 一致、能力齐全
    const mf = JSON.parse(await fs.readFile(path.join(tmpDir, 'manifest.json'), 'utf8'))
    if (mf.id !== id) throw new Error(`manifest.id(${mf.id}) 与目录(${id}) 不一致`)
    for (const c of ['search', 'chapters', 'audio']) {
      if (!(mf.capabilities || []).includes(c)) throw new Error(`manifest 缺能力 ${c}`)
    }
    // 备份旧目录 -> 原子替换
    try { await fs.rename(dir, bakDir) } catch {}
    try { await fs.rename(tmpDir, dir) }
    catch (e) { try { await fs.rename(bakDir, dir) } catch {}; throw e }

    // 更新账本
    await store.update('plugin-updates.json', cur => {
      cur.plugins[id] = { version: plan.version, files: Object.fromEntries(Object.entries(plan.remoteFiles).map(([n, sha]) => [n, { sha }])) }
      return cur
    })
    // 热重载 + 探活
    await registry.reload(id)
    let probe = null
    if (probeFn) { try { probe = await probeFn(registry, id) } catch {} }
    // 探活失败则回滚
    if (probe && probe.status === 'red') {
      await fs.rm(dir, { recursive: true, force: true })
      await fs.rename(bakDir, dir)
      await registry.reload(id)
      return { id, ok: false, message: '更新后探活失败，已回滚', probe }
    }
    try { await fs.rm(bakDir, { recursive: true, force: true }) } catch {}
    return { id, ok: true, message: '更新成功', version: plan.version, probe }
  } catch (e) {
    // 清理临时目录，恢复备份
    try { await fs.rm(tmpDir, { recursive: true, force: true }) } catch {}
    try {
      const dExists = await fs.access(dir).then(() => true).catch(() => false)
      const bExists = await fs.access(bakDir).then(() => true).catch(() => false)
      if (!dExists && bExists) await fs.rename(bakDir, dir)
    } catch {}
    return { id, ok: false, message: e.message }
  }
}

export const githubConfigured = () => true // 仓库公开，匿名 API 可访问；有 token 时限流更高
