import { defineStore } from 'pinia'
import { api } from '../api/client.js'
import { save } from '../composables/usePersist.js'

// 章节标题回写去重签名（模块级，不持久化）
const chaptersSig = new Map()

export const useBookshelfStore = defineStore('bookshelf', {
  state: () => ({
    items: [], // 服务器书架条目
    loaded: false,
    filter: { source: 'all', onlyFavorite: false, q: '', tag: '' }, // tag: '' 全部 / '__none__' 未分组 / 具体标签名
  }),
  getters: {
    byId: (s) => (id) => s.items.find(i => i.id === id),
    allTags: (s) => {
      const set = new Set()
      for (const i of s.items) for (const t of (i.tags || [])) if (t) set.add(t)
      return [...set]
    },
    filtered: (s) => {
      let list = s.items.slice()
      if (s.filter.source !== 'all') list = list.filter(i => i.source === s.filter.source)
      if (s.filter.onlyFavorite) list = list.filter(i => i.favorite)
      if (s.filter.tag === '__none__') list = list.filter(i => !(i.tags || []).length)
      else if (s.filter.tag) list = list.filter(i => (i.tags || []).includes(s.filter.tag))
      const q = (s.filter.q || '').trim().toLowerCase()
      if (q) list = list.filter(i => (i.title || '').toLowerCase().includes(q))
      return list.sort((a, b) => (b.lastPlayedAt || b.addedAt) - (a.lastPlayedAt || a.addedAt))
    },
  },
  actions: {
    async load() {
      const r = await api.bookshelf()
      this.items = r.items || []
      this.loaded = true
      save('zt_shelf_cache', this.items)
    },
    async add(book) {
      const r = await api.addBook({
        id: book.id, source: book.source, title: book.title, author: book.author,
        cover: book.cover, narrator: book.narrator, chaptersCount: book.chaptersCount,
        description: book.description, favorite: book.favorite || false,
      })
      const exists = this.items.findIndex(i => i.id === book.id)
      if (exists >= 0) this.items[exists] = r.item
      else this.items.unshift(r.item)
      save('zt_shelf_cache', this.items)
      return r.item
    },
    async remove(id) {
      await api.removeBook(id)
      this.items = this.items.filter(i => i.id !== id)
      save('zt_shelf_cache', this.items)
    },
    async toggleFavorite(id) {
      const item = this.byId(id)
      if (!item) return
      const r = await api.patchBook(id, { favorite: !item.favorite })
      Object.assign(item, r.item)
      save('zt_shelf_cache', this.items)
    },
    async setTags(id, tags) {
      const clean = [...new Set((Array.isArray(tags) ? tags : []).map(t => String(t).trim()).filter(Boolean))]
      const r = await api.patchBook(id, { tags: clean })
      const item = this.byId(id)
      if (item) Object.assign(item, r.item)
      save('zt_shelf_cache', this.items)
      return r.item
    },
    // 详情页加载章节目录后回写 id->title 映射到书架条目（历史页显示章节标题用）
    async cacheChapters(id, list) {
      if (!this.byId(id) || !Array.isArray(list) || !list.length) return
      const map = {}
      let n = 0
      for (const c of list) {
        if (n >= 2000) break
        const t = String(c?.title || '').trim()
        if (!c?.id || !t) continue
        map[c.id] = t.length > 200 ? t.slice(0, 200) : t
        n++
      }
      const keys = Object.keys(map)
      if (!keys.length) return
      // 同一会话内内容相同不重复写盘（服务端 GET 不回传 chapters，靠本地签名去重）
      const sig = id + '|' + n + '|' + keys[0] + '|' + map[keys[keys.length - 1]]
      if (chaptersSig.get(id) === sig) return
      try {
        await api.patchBook(id, { chapters: map })
        chaptersSig.set(id, sig)
      } catch { /* 回写失败不影响播放 */ }
    },
    // 由播放器调用：同步进度角标
    touch(id, chapterId) {
      const item = this.byId(id)
      if (item) { item.lastChapterId = chapterId; item.lastPlayedAt = Date.now() }
    },
  },
})
