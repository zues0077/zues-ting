<script setup>
import { computed, ref, watch, onBeforeUnmount } from 'vue'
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

// ---- 定时关闭面板 ----
const presets = [15, 30, 45, 60, 90]
const sleepOpen = ref(false)
const customMin = ref('')
const now = ref(Date.now())
let ticker = null

// 倒计时只在面板展开时每秒走（收起后停掉，不常驻）
function startTick() {
  stopTick()
  now.value = Date.now()
  ticker = setInterval(() => { now.value = Date.now() }, 1000)
}
function stopTick() {
  if (ticker) { clearInterval(ticker); ticker = null }
}
onBeforeUnmount(stopTick)
watch(sleepOpen, open => {
  if (open) startTick()
  else { stopTick(); now.value = Date.now() }
})

const remainMs = computed(() => {
  const e = player.sleep.endsAt || 0
  return player.sleep.mode === 'timer' && e > now.value ? e - now.value : 0
})
const remainLabel = computed(() => {
  const s = Math.max(0, Math.ceil(remainMs.value / 1000))
  return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0')
})
// 收起时的摘要：用剩余整分钟粗算（不依赖 tick）；展开时显示实时 mm:ss
const sleepShort = computed(() => {
  if (player.sleep.mode === 'chapter-end') return '本集结束'
  if (sleepOpen.value && remainMs.value > 0) return remainLabel.value
  if (player.sleep.mode === 'timer' && player.sleep.endsAt > 0) {
    const mins = Math.max(0, Math.ceil((player.sleep.endsAt - Date.now()) / 60000))
    return mins > 0 ? mins + '分' : ''
  }
  return ''
})

// 选中态：预设/本集结束（从剩余时间反推，不改持久化结构）
const activeKey = computed(() => {
  if (player.sleep.mode === 'chapter-end') return 'chapter-end'
  if (remainMs.value > 0) {
    const mins = Math.ceil(remainMs.value / 60000)
    if (presets.includes(mins)) return 'p' + mins
  }
  return ''
})
function choosePreset(min) {
  player.setSleep(Date.now() + min * 60_000, 'timer')
  now.value = Date.now()
}
function chooseChapterEnd() {
  player.setSleep(0, 'chapter-end')
}
function chooseCustom() {
  const min = Number(customMin.value)
  if (!Number.isFinite(min) || min <= 0) return
  const capped = Math.min(720, Math.round(min))
  player.setSleep(Date.now() + capped * 60_000, 'timer')
  customMin.value = ''
  now.value = Date.now()
}
function clearSleep() {
  player.setSleep(0, '')
  now.value = Date.now()
}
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
        <button class="chip" :class="{active: sleepOpen || !!player.sleep.mode}" @click="sleepOpen = !sleepOpen">
          定时{{ sleepShort ? ' · ' + sleepShort : '' }}
        </button>
      </div>
      <div v-if="sleepOpen" class="sleep-panel">
        <div class="sleep-presets">
          <button v-for="p in presets" :key="p" class="chip" :class="{active: activeKey === 'p' + p}"
            @click="choosePreset(p)">{{ p }}分</button>
          <button class="chip" :class="{active: activeKey === 'chapter-end'}" @click="chooseChapterEnd">本集结束</button>
        </div>
        <div class="sleep-custom">
          <input v-model="customMin" class="sleep-input" type="number" min="1" max="720" placeholder="自定义分钟"
            @keyup.enter="chooseCustom" />
          <button class="btn sm primary" @click="chooseCustom">确定</button>
          <button class="btn sm ghost" :disabled="!player.sleep.mode" @click="clearSleep">关闭</button>
        </div>
        <div class="sleep-status">
          <template v-if="player.sleep.mode === 'chapter-end'">本集播完自动暂停</template>
          <template v-else-if="remainMs > 0">剩余 <b>{{ remainLabel }}</b></template>
          <template v-else>未开启定时</template>
        </div>
      </div>
      <div v-if="player.error" class="state" style="color:var(--red)">{{ player.error }}</div>
    </div>
  </div>
</template>

<style scoped>
.big-cover { width: 100%; }
.player-hero :deep(.cover-fallback) { border-radius: 20px; }
.sleep-panel {
  max-width: 420px; margin: 14px auto 0; padding: 14px; border-radius: 14px;
  background: var(--bg-2); border: 1px solid var(--border); display: grid; gap: 12px;
}
.sleep-presets { display: flex; flex-wrap: wrap; gap: 8px; justify-content: center; }
.sleep-custom { display: flex; gap: 8px; align-items: center; }
.sleep-input {
  flex: 1; min-width: 0; background: var(--bg-3); border: 1px solid var(--border); color: var(--text);
  padding: 7px 10px; border-radius: 10px; font-size: 13px; outline: none;
}
.sleep-input:focus { border-color: var(--brand); }
.sleep-status { text-align: center; color: var(--text-3); font-size: 12px; }
.sleep-status b { color: var(--accent); font-variant-numeric: tabular-nums; }
</style>
