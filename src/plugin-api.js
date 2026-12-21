// 插件管理 API 路由：list/toggle/config/reload/probe/logs/updates
import * as store from './store.js'
import * as logger from './logger.js'
import * as probe from './probe.js'
import * as admin from './plugin-admin.js'

function json(res, status, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) })
  res.end(body)
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const c of req) {
    size += c.length
    if (size > 512 * 1024) throw new Error('请求体过大')
    chunks.push(c)
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
}

// 返回 true 表示已处理。ctx={registry}
export async function handlePluginApi(method, pathname, q, req, res, ctx) {
  const p = pathname
  const registry = ctx.registry
  let m

  // 列表
  if (p === '/api/plugins' && method === 'GET') {
    const plugins = registry.listAll()
    const probeStatus = await probe.status(false)
    const probeMap = Object.fromEntries(probeStatus.items.map(x => [x.id, x.status]))
    return json(res, 200, {
      plugins: plugins.map(pl => ({ ...pl, probe: probeMap[pl.id] || 'unknown' })),
      githubConfigured: admin.githubConfigured(),
    }), true
  }

  // 启停
  m = p.match(/^\/api\/plugins\/([^/]+)\/state$/)
  if (m && method === 'PUT') {
    const body = await readBody(req)
    const list = await registry.setEnabled(decodeURIComponent(m[1]), !!body.enabled)
    return json(res, 200, { ok: true, plugins: list }), true
  }

  // 重载
  m = p.match(/^\/api\/plugins\/([^/]+)\/reload$/)
  if (m && method === 'POST') {
    await registry.reload(decodeURIComponent(m[1]))
    return json(res, 200, { ok: true }), true
  }

  // 配置
  m = p.match(/^\/api\/plugins\/([^/]+)\/config$/)
  if (m && method === 'GET') return json(res, 200, await admin.getConfig(decodeURIComponent(m[1]))), true
  if (m && method === 'PUT') {
    const body = await readBody(req)
    const result = await admin.saveConfig(decodeURIComponent(m[1]), body.values || body)
    try { await registry.reload(decodeURIComponent(m[1])) } catch {}
    return json(res, 200, result), true
  }

  // 探活
  if (p === '/api/plugins/probe/status' && method === 'GET') {
    return json(res, 200, await probe.status(q.get('detail') === '1')), true
  }
  if (p === '/api/plugins/probe/run' && method === 'POST') {
    const body = await readBody(req).catch(() => ({}))
    const r = await probe.probeAll(registry, body.ids || null)
    return json(res, 200, r), true
  }
  m = p.match(/^\/api\/plugins\/([^/]+)\/probe$/)
  if (m && method === 'POST') return json(res, 200, await probe.probePlugin(registry, decodeURIComponent(m[1]))), true

  // legado 动态健康筛选：手动触发体检 / 查健康状态（仅对实现了 runHealth 的插件有效）
  m = p.match(/^\/api\/plugins\/([^/]+)\/health\/run$/)
  if (m && method === 'POST') {
    const rec = registry.get(decodeURIComponent(m[1]))
    if (!rec || typeof rec.impl?.runHealth !== 'function') return json(res, 404, { error: '插件不支持健康筛选' }), true
    return json(res, 200, await rec.impl.runHealth(rec.host)), true
  }
  m = p.match(/^\/api\/plugins\/([^/]+)\/health\/status$/)
  if (m && method === 'GET') {
    const rec = registry.get(decodeURIComponent(m[1]))
    if (!rec || typeof rec.impl?.healthStatus !== 'function') return json(res, 404, { error: '插件不支持健康筛选' }), true
    return json(res, 200, await rec.impl.healthStatus()), true
  }

  // 日志
  if (p === '/api/logs' && method === 'GET') {
    return json(res, 200, logger.query({
      level: q.get('level'), source: q.get('source'), q: q.get('q'),
      since: q.get('since'), before: q.get('before'),
      limit: Number(q.get('limit') || 200), cursor: q.get('cursor'),
    })), true
  }
  if (p === '/api/logs' && method === 'DELETE') { logger.clear(); return json(res, 200, { ok: true }), true }
  if (p === '/api/logs/stream') {
    if (logger.subscriberCount() >= 20) return json(res, 429, { error: '日志订阅数已达上限' })
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
    res.write(': connected\n\n')
    const un = logger.subscribe(item => { try { res.write(`data: ${JSON.stringify(item)}\n\n`) } catch {} })
    req.on('close', un)
    return true
  }

  // GitHub 更新
  if (p === '/api/plugins/updates/check' && method === 'GET') {
    try { return json(res, 200, await admin.checkUpdates()), true }
    catch (e) { return json(res, 502, { error: e.message }), true }
  }
  if (p === '/api/plugins/updates/apply' && method === 'POST') {
    const body = await readBody(req)
    const ids = body.ids || []
    const results = []
    for (const id of ids) results.push(await admin.applyUpdate(id, { registry, probeFn: probe.probePlugin }))
    return json(res, 200, { results }), true
  }

  return false // 不是插件管理路径，交给其它路由
}
