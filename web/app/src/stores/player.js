import { defineStore } from 'pinia'
import { gateway, api } from '../api/client.js'
import { load, save } from '../composables/usePersist.js'

const PERSIST_KEY = 'zt_player_v1'

export const usePlayerStore = defineStore('player', {
  state: () => ({
    currentChapterId: null,
    context: { bookId: '', chapters: [], order: 'asc' }, // 播放上下文（章节队列）
    queueIndex: -1,
    playing: false,
    currentTime: 0,
    duration: 0,
    rate: 1,
    volume: 0.8,
    url: { value: '', expiresAt: 0, source: '' },
    progress: {}, // chapterId -> {position,duration,updatedAt,completed}
    sleep: { endsAt: 0, mode: '' },
    sheetOpen: false,
    error: '',
    loading: false,
    autoNext: true, // 设置页"自动连播"，settings 加载后覆盖
    _lastReportAt: 0,
  }),
  getters: {
    hasCurrent: (s) => !!s.currentChapterId,
    currentChapter: (s) => s.context.chapters[s.queueIndex] || null,
    nextChapter: (s) => s.context.chapters[s.queueIndex + 1] || null,
    prevChapter: (s) => s.context.chapters[s.queueIndex - 1] || null,
  },
  actions: {
    restore() {
      const d = load(PERSIST_KEY, null)
      if (!d) return
      for (const k of ['rate', 'volume', 'progress', 'sleep', 'currentChapterId', 'context', 'queueIndex']) {
        if (d[k] !== undefined) this[k] = d[k]
      }
    },
    persist() {
      save(PERSIST_KEY, {
        rate: this.rate, volume: this.volume, progress: this.progress,
        sleep: this.sleep, currentChapterId: this.currentChapterId,
        context: this.context, queueIndex: this.queueIndex,
      })
    },
    // 开始播放某章；chapters 为完整章节列表（来自详情页），index 定位
    async play(chapterId, bookId, chapters) {
      this.error = ''
      if (chapters && chapters.length) {
        this.context = { bookId, chapters: chapters.slice(), order: this.context.order || 'asc' }
      }
      const idx = this.context.chapters.findIndex(c => c.id === chapterId)
      this.queueIndex = idx >= 0 ? idx : 0
      this.url = { value: '', expiresAt: 0, source: '' } // 清旧链，避免 watch 先用旧源加载
      this.currentChapterId = chapterId
      this.duration = this.context.chapters[this.queueIndex]?.duration || 0
      this.currentTime = 0
      await this.resolveUrl()
      this.persist()
    },
    async resolveUrl() {
      if (!this.currentChapterId) return
      this.loading = true
      try {
        const r = await gateway.audio(this.currentChapterId)
        // 上游对 UA/Referer 敏感的源（如荔枝FM）会返回同源代理地址 proxyUrl，优先用它播放
        this.url = { value: r.proxyUrl || r.url, expiresAt: r.expiresAt || 0, source: r.source || '' }
        this.error = ''
      } catch (e) {
        this.error = e.message
        throw e
      } finally {
        this.loading = false
      }
    },
    async next() {
      const n = this.nextChapter
      if (!n) return false
      this.flushProgress()
      await this.play(n.id, this.context.bookId)
      return true
    },
    async prev() {
      const p = this.prevChapter
      if (!p) return false
      this.flushProgress()
      await this.play(p.id, this.context.bookId)
      return true
    },
    setOrder(order) {
      this.context.order = order
      this.context.chapters = this.context.chapters.slice().reverse()
      this.queueIndex = this.context.chapters.findIndex(c => c.id === this.currentChapterId)
      this.persist()
    },
    setRate(r) { this.rate = r; this.persist() },
    setVolume(v) { this.volume = v; this.persist() },

    // 本地进度：播放中节流写
    updateTime(t, d) {
      this.currentTime = t
      if (d > 0) this.duration = d
      if (!this.currentChapterId) return
      const now = Date.now()
      const p = this.progress[this.currentChapterId] || {}
      p.position = t
      p.duration = this.duration
      p.updatedAt = now
      this.progress[this.currentChapterId] = p
      // 本地保存节流 5s
      if (now - (p._savedAt || 0) > 5000) {
        p._savedAt = now
        this.persist()
      }
      // 服务器上报节流 12s
      if (now - this._lastReportAt > 12000) this.reportServer()
    },
    flushProgress() {
      if (!this.currentChapterId) return
      const p = this.progress[this.currentChapterId]
      if (p) { p._savedAt = Date.now(); this.persist() }
      this.reportServer()
    },
    async reportServer(force = false) {
      if (!this.currentChapterId || !this.context.bookId) return
      const now = Date.now()
      if (!force && now - this._lastReportAt < 12000) return
      this._lastReportAt = now
      const p = this.progress[this.currentChapterId]
      if (!p) return
      try {
        await api.reportProgress({
          bookId: this.context.bookId,
          chapterId: this.currentChapterId,
          positionMs: Math.floor((p.position || 0) * 1000),
          durationMs: Math.floor((p.duration || this.duration || 0) * 1000),
          title: '',
          finished: !!(p.completed),
        })
      } catch {}
    },
    resumePosition(chapterId) {
      const p = this.progress[chapterId]
      if (!p || !p.duration || p.position >= p.duration * 0.98) return 0
      return p.position
    },
    markCompleted() {
      if (!this.currentChapterId) return
      this.progress[this.currentChapterId].completed = true
      this.persist()
      this.reportServer(true)
    },
    setSleep(endsAt, mode) { this.sleep = { endsAt, mode }; this.persist() },
    // 从服务端设置应用播放偏好（App 启动时调用一次）
    async applyServerSettings() {
      try {
        const r = await api.settings()
        const pb = r.settings?.playback || {}
        if (typeof pb.autoNext === 'boolean') this.autoNext = pb.autoNext
        if (pb.defaultRate && !this._rateTouched) this.setRate(pb.defaultRate)
      } catch {}
    },
  },
})
