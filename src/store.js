// 轻量持久化：JSON 文件 + 按文件路径串行锁 + 原子 rename 写。
// 零依赖，贴合单实例自用。所有业务写接口必须走 update()，禁止在锁外读改写。
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(ROOT, 'data')
const USER_ID = 'default'
const USER_DIR = path.join(DATA_DIR, 'users', USER_ID)

const DEFAULTS = {
  'bookshelf.json': () => ({ version: 1, updatedAt: 0, items: [] }),
  'progress.json': () => ({ version: 1, updatedAt: 0, books: {} }),
  'settings.json': () => ({
    version: 1, updatedAt: 0,
    playback: { autoNext: true, speed: 1, volume: 0.8 },
    ui: { theme: 'dark', language: 'zh-CN', pageSize: 20 },
    network: { audioProxy: false, proxyTimeoutMs: 15000 },
  }),
  'plugin-states.json': () => ({ version: 1, updatedAt: 0, disabled: [] }),
  'plugin-configs.enc.json': () => ({ version: 1, updatedAt: 0, plugins: {} }),
  'plugin-probe-status.json': () => ({ version: 1, updatedAt: 0, plugins: {} }),
  'plugin-updates.json': () => ({ version: 1, updatedAt: 0, repo: '', branch: 'main', plugins: {} }),
}

// filePath -> Promise 串行链
const tails = new Map()
async function withLock(file, fn) {
  const prev = tails.get(file) || Promise.resolve()
  let release
  const gate = new Promise(r => { release = r })
  const tail = prev.then(() => gate)
  tails.set(file, tail)
  await prev
  try { return await fn() }
  finally {
    release()
    if (tails.get(file) === tail) tails.delete(file)
  }
}

async function ensureDirs() {
  await fs.mkdir(USER_DIR, { recursive: true })
}

function fileOf(name) {
  return path.join(USER_DIR, name)
}

// 原子写：临时文件 -> fsync -> rename -> 目录 fsync(Windows 忽略)
async function atomicWrite(file, obj) {
  const dir = path.dirname(file)
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomUUID()}.tmp`)
  const fh = await fs.open(tmp, 'wx')
  try {
    await fh.writeFile(JSON.stringify(obj, null, 2), 'utf8')
    await fh.sync()
  } finally {
    await fh.close()
  }
  try { await fs.rename(tmp, file) }
  catch (e) { try { await fs.unlink(tmp) } catch {} throw e }
  try {
    const dh = await fs.open(dir, 'r')
    try { await dh.sync() } finally { await dh.close() }
  } catch { /* Windows 目录 fsync 不支持，忽略 */ }
}

// 启动时清理本进程命名模式的残留 tmp
async function cleanupTmp() {
  try {
    const names = await fs.readdir(USER_DIR)
    await Promise.all(names
      .filter(n => /^\..+\.\d+\.[0-9a-f-]+\.tmp$/.test(n))
      .map(n => fs.unlink(path.join(USER_DIR, n)).catch(() => {})))
  } catch {}
}

async function readRaw(name) {
  await ensureDirs()
  const file = fileOf(name)
  let text
  try { text = await fs.readFile(file, 'utf8') }
  catch (e) {
    if (e.code === 'ENOENT') return DEFAULTS[name]()
    throw e
  }
  try { return JSON.parse(text) }
  catch {
    // 损坏：尝试 .bak，仍失败则改名 .corrupt-<ts> 并用默认值，绝不静默覆盖
    try {
      const bak = await fs.readFile(file + '.bak', 'utf8')
      return JSON.parse(bak)
    } catch {}
    try {
      await fs.rename(file, file + `.corrupt-${Date.now()}`)
    } catch {}
    return DEFAULTS[name]()
  }
}

// 对外：读（防御性拷贝由调用方决定；这里返回解析结果）
export async function read(name) {
  if (!DEFAULTS[name]) throw new Error('未知存储文件: ' + name)
  return readRaw(name)
}

// 对外：在锁内完成 读 -> 改 -> 原子写。mutator 可同步或异步，返回值透传。
export async function update(name, mutator) {
  if (!DEFAULTS[name]) throw new Error('未知存储文件: ' + name)
  const file = fileOf(name)
  return withLock(file, async () => {
    const cur = await readRaw(name)
    const next = await mutator(cur)
    const value = next === undefined ? cur : next
    value.version = value.version || 1
    value.updatedAt = Date.now()
    await atomicWrite(file, value)
    return value
  })
}

// 备份：把当前值复制到 .bak（在锁内）
export async function backup(name) {
  if (!DEFAULTS[name]) throw new Error('未知存储文件: ' + name)
  const file = fileOf(name)
  return withLock(file, async () => {
    try {
      const text = await fs.readFile(file, 'utf8')
      await fs.writeFile(file + '.bak', text, 'utf8')
      return true
    } catch (e) {
      if (e.code === 'ENOENT') return false
      throw e
    }
  })
}

export async function init() {
  await ensureDirs()
  await cleanupTmp()
  return { dataDir: DATA_DIR, userDir: USER_DIR }
}

export const paths = { DATA_DIR, USER_DIR }
