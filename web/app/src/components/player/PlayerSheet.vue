<script setup>
import { computed, ref } from 'vue'
import { usePlayerStore } from '../../stores/player.js'
import { useBookshelfStore } from '../../stores/bookshelf.js'
import { useAudio } from '../../composables/useAudio.js'
import { formatTime } from '../../utils/id.js'
import CoverImage from '../common/CoverImage.vue'

const player = usePlayerStore()
const shelf = useBookshelfStore()
const audio = useAudio()
const seeking = ref(false)
const rates = [0.75, 1, 1.25, 1.5, 1.75, 2]

const ch = computed(() => player.currentChapter)
const cover = computed(() => shelf.byId(player.context.bookId)?.cover || '')
const title = computed(() => shelf.byId(player.context.bookId)?.title || ch.value?.title || '')
const percent = computed(() => player.duration ? Math.min(100, player.currentTime / player.duration * 100) : 0)

function onSeek(e) {
  seeking.value = false
  audio.seek(Number(e.target.value))
}
function cycleRate() {
  const i = rates.indexOf(player.rate)
  player.setRate(rates[(i + 1) % rates.length])
}
function setSleep(min) {
  if (min === 'chapter-end') player.setSleep(0, 'chapter-end')
  else if (min > 0) player.setSleep(Date.now() + min * 60_000, 'timer')
  else player.setSleep(0, '')
}
const sleepLabel = computed(() => {
  if (player.sleep.mode === 'chapter-end') return '本集结束'
  if (player.sleep.endsAt) return Math.max(0, Math.ceil((player.sleep.endsAt - Date.now()) / 60000)) + '分'
  return '定时'
})
</script>

<template>
  <div class="sheet-mask" @click="player.sheetOpen = false"></div>
  <div class="sheet">
    <button class="icon-btn close" @click="player.sheetOpen = false">✕</button>
    <div class="player-hero">
      <CoverImage class="big-cover" :src="cover" :alt="title" />
      <h2>{{ title }}</h2>
      <div class="sub">{{ ch?.title || '' }}</div>
    </div>
    <div class="player-bar container">
      <input type="range" min="0" :max="player.duration || 0" step="1" :value="player.currentTime"
        @mousedown="seeking = true" @touchstart="seeking = true" @change="onSeek" />
      <div class="player-times">
        <span>{{ formatTime(player.currentTime) }}</span>
        <span>{{ formatTime(player.duration) }}</span>
      </div>
      <div class="player-ctrl">
        <button class="icon-btn" title="上一集" @click="player.prev().catch(()=>{})">⏮</button>
        <button class="icon-btn" title="后退15秒" @click="audio.skip(-15)">↺15</button>
        <button class="icon-btn main" @click="audio.toggle()">{{ player.playing ? '⏸' : '▶' }}</button>
        <button class="icon-btn" title="前进15秒" @click="audio.skip(15)">15↻</button>
        <button class="icon-btn" title="下一集" @click="player.next().catch(()=>{})">⏭</button>
      </div>
      <div class="player-extra">
        <button class="chip" @click="cycleRate">倍速 {{ player.rate }}x</button>
        <button class="chip" @click="setSleep(15)">15分</button>
        <button class="chip" @click="setSleep(30)">30分</button>
        <button class="chip" @click="setSleep('chapter-end')">本集结束</button>
        <button class="chip" @click="setSleep(0)">关定时({{ sleepLabel }})</button>
      </div>
      <div v-if="player.error" class="state" style="color:var(--red)">{{ player.error }}</div>
    </div>
  </div>
</template>

<style scoped>
.big-cover { width: 100%; }
.player-hero :deep(.cover-fallback) { border-radius: 20px; }
</style>
