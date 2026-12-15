// 生成 scrypt 密码哈希：node tools/hashpass.js <密码>
// 输出 scrypt$salt$hex，把它作为 ADMIN_PASS_HASH 环境变量
import crypto from 'node:crypto'
const pass = process.argv[2]
if (!pass) { console.error('用法: node tools/hashpass.js <密码>'); process.exit(1) }
const salt = crypto.randomBytes(16)
const hash = crypto.scryptSync(pass, salt, 32)
console.log('scrypt$' + salt.toString('hex') + '$' + hash.toString('hex'))
