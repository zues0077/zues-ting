// 插件加载器：扫描 plugins/<id>/ 下的 manifest.json + index.js，加载并校验
import fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { makeHost } from './host.js'

const REQUIRED_CAPS = ['search', 'chapters', 'audio']

export class PluginRegistry {
  constructor(pluginsDir) {
    this.pluginsDir = pluginsDir
    this.plugins = new Map() // id -> { manifest, impl, host }
  }

  async loadAll() {
    let entries
    try { entries = await fs.readdir(this.pluginsDir, { withFileTypes: true }) }
    catch { return [] }
    const loaded = []
    for (const e of entries) {
      if (!e.isDirectory()) continue
      try {
        const p = await this.loadOne(e.name)
        loaded.push(p)
      } catch (err) {
        console.error(`[registry] 加载插件 ${e.name} 失败:`, err.message)
      }
    }
    return loaded
  }

  async loadOne(id) {
    const dir = path.join(this.pluginsDir, id)
    const manifestPath = path.join(dir, 'manifest.json')
    const indexPath = path.join(dir, 'index.js')
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'))
    if (!manifest.id || !manifest.name) throw new Error('manifest 缺 id/name')
    const caps = manifest.capabilities || []
    for (const c of REQUIRED_CAPS) {
      if (!caps.includes(c)) throw new Error(`插件 ${id} 缺能力: ${c}`)
    }
    const mod = await import(pathToFileURL(indexPath).href)
    const impl = mod.default || mod
    for (const fn of REQUIRED_CAPS) {
      if (typeof impl[fn] !== 'function') throw new Error(`插件 ${id} 未实现 ${fn}()`)
    }
    const host = makeHost(manifest.id, manifest)
    if (typeof impl.init === 'function') await impl.init(host, manifest)
    const rec = { manifest, impl, host }
    this.plugins.set(manifest.id, rec)
    console.log(`[registry] 已加载插件 ${manifest.id} (${manifest.name}) v${manifest.version || '-'}`)
    return rec
  }

  get(id) { return this.plugins.get(id) }

  list() {
    return [...this.plugins.values()].map(r => ({
      id: r.manifest.id, name: r.manifest.name, version: r.manifest.version,
      capabilities: r.manifest.capabilities,
    }))
  }
}
