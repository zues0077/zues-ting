import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// 用独立数据目录，避免测试污染真实 data/（此前未隔离，把 20 条 lrts:0..19 写进了 data/users/default/bookshelf.json）
const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', '.test-store')
fs.rmSync(DIR, { recursive: true, force: true })
process.env.DATA_DIR = DIR
// 静态 import 已提前求值 module 顶层 DATA_DIR，需动态载入 store 才能让 env 生效
const store = await import('../src/store.js')

const info = await store.init()
console.log('init', info)

const empty = await store.read('bookshelf.json')
assert.equal(empty.items.length, 0)

// 并发写 20 次，全部保留
await Promise.all(Array.from({ length: 20 }, (_, i) =>
  store.update('bookshelf.json', cur => {
    cur.items.push({ id: 'lrts:' + i, title: 'b' + i })
    return cur
  })
))
const after = await store.read('bookshelf.json')
assert.equal(after.items.length, 20, '并发写应保留全部 20 条')
console.log('concurrent write ok, items=', after.items.length)

// 进度合并
await store.update('progress.json', cur => {
  cur.books['lrts:1'] = { source: 'lrts', chapters: { 'lrts:1|1|1': { positionMs: 1234, durationMs: 5000 } } }
})
const p = await store.read('progress.json')
assert.equal(p.books['lrts:1'].chapters['lrts:1|1|1'].positionMs, 1234)
console.log('progress write ok')

// 备份
await store.backup('bookshelf.json')
console.log('backup ok')

console.log('ALL_OK')
