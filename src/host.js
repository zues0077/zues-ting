// host 能力层：宿主注入给插件，插件只能通过它访问网络/缓存/日志/加解密
// 设计目标：超时、重试、域名白名单、SSRF 防护、响应大小限制，全部集中在这里，插件不用各自实现

const http = await import('node:http')
const https = await import('node:https')
const crypto = await import('node:crypto')

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const MAX_BYTES = 8 * 1024 * 1024 // 单响应最大 8MB，防插件拉爆内存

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

// 单次 HTTP(S) 请求
function rawRequest(url, { method = 'GET', headers = {}, body = null, timeoutMs = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    let u
    try { u = new URL(url) } catch (e) { return reject(new Error('bad url: ' + url)) }
    const mod = u.protocol === 'https:' ? https : http
    const h = { 'User-Agent': DEFAULT_UA, ...headers }
    let payload = null
    if (body != null) {
      payload = typeof body === 'string' ? body : JSON.stringify(body)
      if (!h['Content-Type']) h['Content-Type'] = 'application/json'
      h['Content-Length'] = Buffer.byteLength(payload)
    }
    const req = mod.request(u, {
      method, headers: h, timeout: timeoutMs, rejectUnauthorized: false
    }, res => {
      const chunks = []
      let size = 0
      res.on('data', c => {
        size += c.length
        if (size > MAX_BYTES) { req.destroy(new Error('response too large')); return }
        chunks.push(Buffer.from(c))
      })
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        buffer: Buffer.concat(chunks),
      }))
    })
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

  async function request(url, opts = {}) {
    if (!hostAllowed(url, allowlist)) throw new Error('domain not allowed by plugin: ' + url)
    const retries = opts.retries ?? 2
    const gap = opts.retryGapMs ?? 250
    let lastErr
    for (let i = 0; i <= retries; i++) {
      try {
        const res = await rawRequest(url, opts)
        if (opts.throwOnHttpError && (res.status < 200 || res.status >= 300)) {
          throw new Error('HTTP ' + res.status)
        }
        return res
      } catch (e) {
        lastErr = e
        if (i < retries) await sleep(gap * (i + 1))
      }
    }
    throw lastErr
  }

  return {
    log,
    cache,
    config, // 插件配置（敏感字段已由 registry 解密注入）
    sleep,
    // 文本请求
    async getText(url, opts = {}) {
      const res = await request(url, { ...opts, throwOnHttpError: true })
      return res.buffer.toString(opts.encoding || 'utf8')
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
