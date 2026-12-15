import * as store from '../src/store.js'
import assert from 'node:assert/strict'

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
