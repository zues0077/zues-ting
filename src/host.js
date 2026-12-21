// host 能力层：宿主注入给插件，插件只能通过它访问网络/缓存/日志/加解密
// 设计目标：超时、重试、域名白名单、SSRF 防护、响应大小限制，全部集中在这里，插件不用各自实现

const http = await import('node:http')
const https = await import('node:https')
const crypto = await import('node:crypto')

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const MAX_BYTES = 8 * 1024 * 1024 // 单响应最大 8MB，防插件拉爆内存
// 单响应上限可被插件按需放宽（如 legado 插件拉 hub 的 15MB 全量书源包）；
// 只允许上调、有硬顶，避免插件无节制吃内存。
const MAX_BYTES_HARD = 40 * 1024 * 1024

function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }

function makeLog(sourceId) {
  const tag = `[${sourceId || 'host'}]`
  return {
    info: (...a) => console.log(tag, ...a),
    warn: (...a) => console.warn(tag, ...a),
    error: (...a) => console.error(tag, ...a),
  }
}

// 短 TTL 内存缓存，仅缓存元数据/章节等稳定数据，音频直链禁止缓存
class Cache {
  constructor() { this.m = new Map() }
  get(k) {
    const e = this.m.get(k)
    if (!e) return null
    if (e.exp && Date.now() > e.exp) { this.m.delete(k); return null }
    return e.v
  }
  set(k, v, ttlMs = 0) {
    this.m.set(k, { v, exp: ttlMs > 0 ? Date.now() + ttlMs : 0 })
  }
  del(k) { this.m.delete(k) }
  clear() { this.m.clear() }
}

// 检查 URL 域名是否在插件声明的白名单内（支持 *.example.com）
// 导出给宿主复用（如 /audio/proxy 回源前校验插件返回的音频地址）
export function hostAllowed(url, allowlist) {
  if (!allowlist || allowlist.length === 0) return true // 未声明则不限（插件 manifest 应声明）
  let hostname
  try { hostname = new URL(url).hostname.toLowerCase() } catch { return false }
  return allowlist.some(rule => {
    const r = rule.toLowerCase().replace(/^\*\./, '')
    return hostname === r || hostname.endsWith('.' + r)
  })
}

// 单次 HTTP(S) 请求。proxyUrl 可选：走 HTTP 代理（http 用绝对 URL，https 用 CONNECT 隧道），零依赖。
function rawRequest(url, { method = 'GET', headers = {}, body = null, timeoutMs = 10000, maxBytes = MAX_BYTES, proxyUrl = '' } = {}) {
  return new Promise((resolve, reject) => {
    let u
    try { u = new URL(url) } catch (e) { return reject(new Error('bad url: ' + url)) }
    const h = { 'User-Agent': DEFAULT_UA, ...headers }
    const limit = Math.min(Math.max(Number(maxBytes) || MAX_BYTES, 1024), MAX_BYTES_HARD)
    let payload = null
    if (body != null) {
      payload = typeof body === 'string' ? body : JSON.stringify(body)
      if (!h['Content-Type']) h['Content-Type'] = 'application/json'
      h['Content-Length'] = Buffer.byteLength(payload)
    }
    const onData = (res, req) => {
      const chunks = []
      let size = 0
      res.on('data', c => {
        size += c.length
        if (size > limit) { req.destroy(new Error('response too large')); return }
        chunks.push(Buffer.from(c))
      })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buffer: Buffer.concat(chunks) }))
    }

    // 代理分支
    if (proxyUrl) {
      let p
      try { p = new URL(proxyUrl) } catch { return reject(new Error('bad proxyUrl: ' + proxyUrl)) }
      if (p.protocol !== 'http:' && p.protocol !== 'https:') return reject(new Error('proxy 协议不支持: ' + p.protocol))
      const proxyMod = p.protocol === 'https:' ? https : http
      // http 目标：请求发给代理，path 用绝对 URL
      if (u.protocol === 'http:') {
        const ph = { ...h, Host: u.host }
        const req = proxyMod.request(p, { method, headers: ph, path: url, timeout: timeoutMs, rejectUnauthorized: false }, res => onData(res, req))
        req.on('timeout', () => req.destroy(new Error('timeout')))
        req.on('error', reject)
        if (payload) req.write(payload)
        return req.end()
      }
      // https 目标：CONNECT 建隧道，再在隧道里发 https 请求
      const connectReq = proxyMod.request(p, {
        method: 'CONNECT',
        path: `${u.hostname}:${u.port || 443}`,
        headers: { Host: `${u.hostname}:${u.port || 443}` },
        timeout: timeoutMs, rejectUnauthorized: false,
      })
      connectReq.on('connect', (res, socket) => {
        if (res.statusCode !== 200) { socket.destroy(); return reject(new Error('proxy CONNECT ' + res.statusCode)) }
        const req = https.request({
          method, headers: h, agent: false, socket, servername: u.hostname,
          timeout: timeoutMs, rejectUnauthorized: false,
        }, r2 => onData(r2, req))
        req.on('timeout', () => req.destroy(new Error('timeout')))
        req.on('error', reject)
        if (payload) req.write(payload)
        req.end()
      })
      connectReq.on('timeout', () => connectReq.destroy(new Error('proxy connect timeout')))
      connectReq.on('error', reject)
      return connectReq.end()
    }

    // 直连分支（原有逻辑）
    const mod = u.protocol === 'https:' ? https : http
    const req = mod.request(u, {
      method, headers: h, timeout: timeoutMs, rejectUnauthorized: false
    }, res => onData(res, req))
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

// 构造给插件的 host 对象
export function makeHost(sourceId, manifest, opts = {}) {
  const log = makeLog(sourceId)
  const cache = new Cache()
  const allowlist = manifest?.permissions?.network || []
  const config = opts.config || {}
  // 动态白名单：插件运行时可注册额外域名（如 legado 插件从 hub 拉到的源，域名事先不可知）。
  // 只能由插件自己在 init/运行中追加，宿主侧仍会做校验；不落盘，重启后由插件重新注册。
  const dynamicAllow = []
  const effectiveAllow = () => [...allowlist, ...dynamicAllow]

  async function request(url, opts = {}) {
    let curUrl = url
    let curOpts = opts
    // 代理：插件级默认（config.proxyUrl）+ 请求级覆盖（opts.proxyUrl，传空串=直连）
    const pluginProxy = config?.proxyUrl || ''
    if (!Object.prototype.hasOwnProperty.call(curOpts, 'proxyUrl') && pluginProxy) {
      curOpts = { ...curOpts, proxyUrl: pluginProxy }
    }
    const maxRedirects = opts.followRedirect ? (opts.maxRedirects ?? 3) : 0
    for (let redirect = 0; redirect <= maxRedirects; redirect++) {
      if (!hostAllowed(curUrl, effectiveAllow())) throw new Error('domain not allowed by plugin: ' + curUrl)
      const retries = curOpts.retries ?? 2
      const gap = curOpts.retryGapMs ?? 250
      let lastErr
      let res
      for (let i = 0; i <= retries; i++) {
        try {
          res = await rawRequest(curUrl, curOpts)
          // 重定向跟随开启时，3xx 不视为错误（后续会继续跟随）；未开启时保持原有行为
          const isRedirect = res.status >= 300 && res.status < 400 && !!res.headers?.location
          const httpErr = curOpts.throwOnHttpError && !(opts.followRedirect && isRedirect) && (res.status < 200 || res.status >= 300)
          if (httpErr) throw new Error('HTTP ' + res.status)
          break
        } catch (e) {
          lastErr = e
          if (i < retries) await sleep(gap * (i + 1))
        }
      }
      if (!res) throw lastErr
      // 可选重定向跟随：每跳都重新过白名单（防 SSRF）。默认关闭，仅 legado 等插件显式开启。
      if (opts.followRedirect && res.status >= 300 && res.status < 400 && res.headers?.location) {
        if (redirect === maxRedirects) return res
        let next
        try { next = new URL(res.headers.location, curUrl).toString() } catch { return res }
        if (res.status === 303) curOpts = { ...curOpts, method: 'GET', body: null }
        // 受控放行：legado 这类从信任源清单加载的插件，允许请求跟随到任意重定向域名
        // （很多有声站会 http→https 或换主域名，不放行则整类源全部失效）。
        // 仅当插件显式声明 allowRedirectHosts 时生效，且只影响该插件实例的动态白名单。
        if (opts.allowRedirectHosts) {
          try {
            const nh = new URL(next).hostname.toLowerCase()
            if (nh && !dynamicAllow.includes(nh)) dynamicAllow.push(nh)
          } catch {}
        }
        curUrl = next
        continue
      }
      return res
    }
  }

  return {
    log,
    cache,
    config, // 插件配置（敏感字段已由 registry 解密注入）
    sleep,
    // 追加允许访问的域名（支持 *.example.com）；只影响本插件实例
    allowHosts(hosts) {
      for (const h of [].concat(hosts || [])) {
        const v = String(h || '').trim().toLowerCase()
        if (v && !dynamicAllow.includes(v)) dynamicAllow.push(v)
      }
    },
    allowedHosts() { return effectiveAllow() },
    // 文本请求
    async getText(url, opts = {}) {
      const res = await request(url, { ...opts, throwOnHttpError: true })
      return res.buffer.toString(opts.encoding || 'utf8')
    },
    // 原始字节（需要自行按 charset 解码时用，如 GBK 页面）
    async getBuffer(url, opts = {}) {
      const res = await request(url, { ...opts, throwOnHttpError: true })
      return res.buffer
    },
    // JSON 请求
    async getJson(url, opts = {}) {
      const txt = await this.getText(url, opts)
      try { return JSON.parse(txt) } catch (e) { throw new Error('invalid json from ' + url) }
    },
    async postJson(url, body, opts = {}) {
      const res = await request(url, { ...opts, method: 'POST', body, throwOnHttpError: true })
      const txt = res.buffer.toString('utf8')
      try { return JSON.parse(txt) } catch { return txt }
    },
    // 原始请求（插件需要自定义 header/二进制时）
    request,
    // 加解密常用工具
    crypto: {
      md5: s => crypto.createHash('md5').update(s).digest('hex'),
      sha256: s => crypto.createHash('sha256').update(s).digest('hex'),
      aesEcbDecrypt: (data, key, inputEnc = 'base64', outEnc = 'utf8') => {
        const d = crypto.createDecipheriv('aes-128-ecb', Buffer.from(key), null)
        const out = Buffer.concat([d.update(Buffer.from(data, inputEnc)), d.final()])
        return out.toString(outEnc)
      },
      aesCbcDecrypt: (data, key, iv, inputEnc = 'base64', outEnc = 'utf8') => {
        const d = crypto.createDecipheriv('aes-128-cbc', Buffer.from(key), Buffer.from(iv))
        const out = Buffer.concat([d.update(Buffer.from(data, inputEnc)), d.final()])
        return out.toString(outEnc)
      },
      base64Encode: s => Buffer.from(s).toString('base64'),
      base64Decode: (s, enc = 'utf8') => Buffer.from(s, 'base64').toString(enc),
    },
  }
}
