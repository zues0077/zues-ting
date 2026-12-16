// 插件加载器：扫描 plugins/<id>/ 下的 manifest.json + index.js，加载并校验
// 增强：启停(plugin-states)、配置注入(host.config)、热重载(cache-busting)、日志入环
import fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { makeHost } from './host.js'
import * as store from './store.js'
import { decrypt } from './crypto-store.js'
import { makePluginLog } from './logger.js'

const REQUIRED_CAPS = ['search', 'chapters', 'audio']

export class PluginRegistry {
  constructor(pluginsDir) {
    this.pluginsDir = pluginsDir
    this.plugins = new Map() // id -> { manifest, impl, host }
    this.known = new Map() // 所有发现的插件（含禁用/加载失败）
  }

  async loadAll() {
    let entries
    try { entries = await fs.readdir(this.pluginsDir, { withFileTypes: true }) }
    catch { return [] }
    const states = await store.read('plugin-states.json')
    const disabled = new Set(states.disabled || [])
    const loaded = []
    for (const e of entries) {
      if (!e.isDirectory()) continue
      if (disabled.has(e.name)) {
        // 禁用插件：读 manifest 供管理列表展示，但不加载实现
        try {
          const manifest = JSON.parse(await fs.readFile(path.join(this.pluginsDir, e.name, 'manifest.json'), 'utf8'))
          this.known.set(manifest.id, { manifest, enabled: false, error: null })
        } catch { this.known.set(e.name, { manifest: { id: e.name, name: e.name }, enabled: false, error: 'manifest 读取失败' }) }
        continue
      }
      try {
        const p = await this.loadOne(e.name)
        loaded.push(p)
      } catch (err) {
        console.error(`[registry] 加载插件 ${e.name} 失败:`, err.message)
        this.known.set(e.name, { manifest: { id: e.name, name: e.name }, enabled: true, error: err.message })
      }
    }
    return loaded
  }

  // 读取插件配置（敏感字段解密）并注入 makeHost
  async buildHost(manifest, id) {
    const cfgs = await store.read('plugin-configs.enc.json')
    const raw = cfgs.plugins?.[id] || {}
    const config = {}
    for (const [k, v] of Object.entries(raw)) {
      config[k] = typeof v === 'string' && v.startsWith('encrypted:v1:')
        ? await decrypt(v, id).catch(() => '')
        : v
    }
    const host = makeHost(manifest.id, manifest, { config })
    // 插件日志改走 ring（makeLog 在 host 内是闭包，这里用 logSink 覆盖）
    const plog = makePluginLog(manifest.id)
    host.log = plog
    return host
  }

  // 卸载旧插件实例：给插件一个停手的机会（停止重试/定时器/释放句柄），再摘掉引用。
  // 注意 ESM 模块缓存无法清除，旧实例的闭包仍在内存里 → reload 前必须显式告知它别再用旧状态打上游
  async shutdownRecord(rec, why) {
    if (!rec) return
    try {
      if (typeof rec.impl?.shutdown === 'function') await rec.impl.shutdown(why)
    } catch (err) {
      console.error(`[registry] 插件 ${rec.manifest?.id} shutdown 失败:`, err.message)
    }
  }

  async loadOne(id, { reload = false } = {}) {
    const dir = path.join(this.pluginsDir, id)
    const manifestPath = path.join(dir, 'manifest.json')
    const indexPath = path.join(dir, 'index.js')
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'))
    if (!manifest.id || !manifest.name) throw new Error('manifest 缺 id/name')
    const caps = manifest.capabilities || []
    for (const c of REQUIRED_CAPS) {
      if (!caps.includes(c)) throw new Error(`插件 ${id} 缺能力: ${c}`)
    }
    // reload 时加 query 让 ESM 重新加载（注意：旧模块的定时器/闭包无法撤销）
    const url = pathToFileURL(indexPath).href + (reload ? `?v=${Date.now()}` : '')
    const mod = await import(url)
    const impl = mod.default || mod
    for (const fn of REQUIRED_CAPS) {
      if (typeof impl[fn] !== 'function') throw new Error(`插件 ${id} 未实现 ${fn}()`)
    }
    const host = await this.buildHost(manifest, manifest.id)
    if (typeof impl.init === 'function') await impl.init(host, manifest)
    const rec = { manifest, impl, host }
    // 新实例就绪后再关闭旧实例，中间不留空窗
    const prev = this.plugins.get(manifest.id)
    this.plugins.set(manifest.id, rec)
    if (prev && prev !== rec) await this.shutdownRecord(prev, reload ? 'reload' : 'replace')
    this.known.set(manifest.id, { manifest, enabled: true, error: null })
    console.log(`[registry] ${reload ? '重载' : '已加载'}插件 ${manifest.id} (${manifest.name}) v${manifest.version || '-'}`)
    return rec
  }

  get(id) { return this.plugins.get(id) }

  list() {
    return [...this.plugins.values()].map(r => ({
      id: r.manifest.id, name: r.manifest.name, version: r.manifest.version,
      capabilities: r.manifest.capabilities,
    }))
  }

  // 管理列表：含禁用/失败插件
  listAll() {
    const out = []
    for (const [id, k] of this.known) {
      out.push({
        id, name: k.manifest.name || id, version: k.manifest.version || '',
        capabilities: k.manifest.capabilities || [], enabled: k.enabled,
        error: k.error || null,
      })
    }
    return out.sort((a, b) => a.id.localeCompare(b.id))
  }

  // 启用/禁用（同步更新 plugin-states.json）
  async setEnabled(id, enabled) {
    await store.update('plugin-states.json', cur => {
      const s = new Set(cur.disabled || [])
      if (enabled) s.delete(id); else s.add(id)
      cur.disabled = [...s]
      return cur
    })
    if (enabled) {
      await this.loadOne(id, { reload: this.plugins.has(id) })
    } else {
      const prev = this.plugins.get(id)
      this.plugins.delete(id)
      await this.shutdownRecord(prev, 'disable')
      const k = this.known.get(id)
      if (k) k.enabled = false
    }
    return this.listAll()
  }

  async reload(id) {
    const wasLoaded = this.plugins.has(id)
    await this.loadOne(id, { reload: wasLoaded })
    return this.listAll()
  }
}
