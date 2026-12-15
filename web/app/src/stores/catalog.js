import { defineStore } from 'pinia'
import { gateway } from '../api/client.js'

export const useCatalogStore = defineStore('catalog', {
  state: () => ({
    sources: [],
    searchCache: {}, // key: source|q|page -> {books,total,at}
    chaptersCache: {}, // bookId -> {list,total,at,order}
    hotWords: ['评书', '有声小说', '单田芳', '三体', '剑来', '盗墓笔记'],
  }),
  actions: {
    async loadSources() {
      if (this.sources.length) return this.sources
      try {
        const r = await gateway.sources()
        this.sources = r.sources || []
      } catch {}
      return this.sources
    },
    async search(source, q, page = 1) {
      const key = `${source}|${q}|${page}`
      const hit = this.searchCache[key]
      if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit
      const r = await gateway.search(source, q, page)
      const val = { books: r.books || [], total: r.total || 0, at: Date.now() }
      this.searchCache[key] = val
      return val
    },
    async loadChapters(bookId, force = false) {
      const hit = this.chaptersCache[bookId]
      if (!force && hit && Date.now() - hit.at < 20 * 60 * 1000) return hit
      const r = await gateway.chapters(bookId)
      const val = { list: r.chapters || [], total: r.total || 0, at: Date.now(), order: hit?.order || 'asc' }
      this.chaptersCache[bookId] = val
      return val
    },
    setOrder(bookId, order) {
      const hit = this.chaptersCache[bookId]
      if (hit) hit.order = order
    },
  },
})
