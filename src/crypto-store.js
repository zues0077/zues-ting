// 插件配置凭证加密：AES-256-GCM + 独立IV + AAD绑定插件ID。零依赖。
import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { paths } from './store.js'

let key = null

async function loadKey() {
  if (key) return key
  const envKey = process.env.DATA_ENCRYPTION_KEY || ''
  if (envKey) {
    key = Buffer.from(envKey, 'base64')
    if (key.length !== 32) throw new Error('DATA_ENCRYPTION_KEY 必须是 base64 编码的 32 字节')
    return key
  }
  const keyFile = path.join(paths.DATA_DIR, '.secret.key')
  try {
    key = Buffer.from((await fs.readFile(keyFile, 'utf8')).trim(), 'base64')
    if (key.length !== 32) throw new Error('bad key')
  } catch {
    key = crypto.randomBytes(32)
    await fs.writeFile(keyFile, key.toString('base64'), { mode: 0o600 })
    console.warn('[crypto] 已生成数据加密密钥 data/.secret.key，请务必备份，丢失后加密配置不可恢复')
  }
  return key
}

function aad(pluginId) { return Buffer.from('zues-ting:' + pluginId) }

export async function encrypt(value, pluginId) {
  const k = await loadKey()
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', k, iv)
  cipher.setAAD(aad(pluginId))
  const ct = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `encrypted:v1:${iv.toString('base64')}:${tag.toString('base64')}:${ct.toString('base64')}`
}

export async function decrypt(enc, pluginId) {
  if (typeof enc !== 'string' || !enc.startsWith('encrypted:v1:')) return enc
  const k = await loadKey()
  const [, , ivB64, tagB64, ctB64] = enc.split(':')
  const decipher = crypto.createDecipheriv('aes-256-gcm', k, Buffer.from(ivB64, 'base64'))
  decipher.setAAD(aad(pluginId))
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'))
  return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()]).toString('utf8')
}

export function mask(value) {
  const s = String(value ?? '')
  if (!s) return ''
  if (s.startsWith('encrypted:')) return '********'
  return s.length <= 8 ? '****' : s.slice(0, 4) + '****' + s.slice(-4)
}

export function isEncrypted(value) {
  return typeof value === 'string' && value.startsWith('encrypted:')
}
