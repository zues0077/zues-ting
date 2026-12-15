// 单例 HTMLAudioElement：全应用只有一个 audio，路由切换不中断播放
// 关键：腾讯 CDN 无 ACAO，禁止设置 crossorigin；媒体元素默认 no-cors 可正常播放/拖动
import { watch } from 'vue'
import { usePlayerStore } from '../stores/player.js'

let audioEl = null
let bound = false
let player = null
let seekPlan = null // 待恢复的播放位置

export function getAudio() {
  if (!audioEl) audioEl = new Audio()
  return audioEl
}

export function initAudio() {
  player = usePlayerStore()
  const a = getAudio()
  a.preload = 'metadata'
  if (bound) return
  bound = true

  a.addEventListener('timeupdate', () => {
    player.updateTime(a.currentTime, a.duration || 0)
    // 签名临近过期：提前 60s 重新取链
    const exp = player.url.expiresAt
    if (exp && Date.now() >= exp - 60_000 && !a.paused) {
      refreshUrl()
    }
    // 睡眠定时
    if (player.sleep.endsAt && Date.now() >= player.sleep.endsAt) {
      a.pause()
      player.setSleep(0, '')
    }
  })

  a.addEventListener('play', () => { player.playing = true })
  a.addEventListener('pause', () => { player.playing = false; player.flushProgress() })
  a.addEventListener('ended', () => {
    player.markCompleted()
    if (player.sleep.mode === 'chapter-end') {
      a.pause(); player.setSleep(0, '')
      return
    }
    // 设置页"自动连播"关闭时不自动切下一章
    if (player.autoNext === false) return
    if (player.context.order) player.next().catch(() => {})
  })
  a.addEventListener('error', () => {
    if (!player.currentChapterId) return
    // 取链失败重试一次
    if (!a.dataset.retried) {
      a.dataset.retried = '1'
      player.resolveUrl().then(() => {
        if (player.url.value) { a.src = player.url.value; a.dataset.retried = ''; a.play().catch(() => {}) }
      }).catch(() => { player.error = '播放失败，请重试' })
    } else {
      player.error = '播放失败，请重试'
      a.dataset.retried = ''
    }
  })

  // 章节或音源变化时加载：监听 id + url，解决"重复点当前章/刷新后同 id"不触发的问题
  let lastLoadedId = ''
  watch(() => [player.currentChapterId, player.url.value], async ([id, url]) => {
    if (!id || !url) return
    const chapterChanged = id !== lastLoadedId
    lastLoadedId = id
    if (chapterChanged) seekPlan = player.resumePosition(id)
    a.src = url
    a.load()
    if (seekPlan > 0) {
      const onMeta = () => {
        if (seekPlan > 0 && a.duration) {
          a.currentTime = Math.min(seekPlan, a.duration - 1)
          seekPlan = null
        }
        a.removeEventListener('loadedmetadata', onMeta)
      }
      a.addEventListener('loadedmetadata', onMeta)
    }
    a.play().catch(() => { /* 需用户手势，由调用方再点一次 */ })
  })

  // rate / volume 同步
  watch(() => player.rate, r => { a.playbackRate = r })
  watch(() => player.volume, v => { a.volume = v })
  a.playbackRate = player.rate
  a.volume = player.volume
}

async function refreshUrl() {
  const a = getAudio()
  const saved = a.currentTime
  try {
    await player.resolveUrl()
    if (player.url.value) {
      a.src = player.url.value
      a.load()
      const onMeta = () => { a.currentTime = saved; a.removeEventListener('loadedmetadata', onMeta) }
      a.addEventListener('loadedmetadata', onMeta)
    }
  } catch {}
}

export function useAudio() {
  const a = getAudio()
  const p = usePlayerStore()
  return {
    toggle() {
      if (!p.currentChapterId) return
      if (a.paused) a.play().catch(() => {})
      else a.pause()
    },
    play() { if (p.currentChapterId && a.paused) a.play().catch(() => {}) },
    pause() { a.pause() },
    seek(t) { if (Number.isFinite(t)) a.currentTime = Math.max(0, Math.min(t, a.duration || t)) },
    skip(sec) { a.currentTime = Math.max(0, Math.min(a.currentTime + sec, a.duration || Infinity)) },
  }
}
