<script setup>
import { computed } from 'vue'
import { usePlayerStore } from '../../stores/player.js'
import { useBookshelfStore } from '../../stores/bookshelf.js'
import { useAudio } from '../../composables/useAudio.js'
import { formatTime } from '../../utils/id.js'
import CoverImage from '../common/CoverImage.vue'

const player = usePlayerStore()
const shelf = useBookshelfStore()
const audio = useAudio()
const ch = computed(() => player.currentChapter)
const cover = computed(() => shelf.byId(player.context.bookId)?.cover || ch.value?.cover || '')
const percent = computed(() => player.duration ? Math.min(100, player.currentTime / player.duration * 100) : 0)
</script>

<template>
  <div class="bottom-player">
    <div class="inner">
      <div class="bp-cover" @click="player.sheetOpen = true"><CoverImage :src="cover" alt="" /></div>
      <div class="bp-info" @click="player.sheetOpen = true">
        <div class="t">{{ ch?.title || '正在播放' }}</div>
        <div class="s">{{ formatTime(player.currentTime) }} / {{ formatTime(player.duration) }} · {{ player.rate }}x</div>
        <div class="bp-progress"><i :style="{ width: percent + '%' }"></i></div>
      </div>
      <div class="bp-controls">
        <button class="icon-btn" title="上一集" @click="player.prev().catch(()=>{})">⏮</button>
        <button class="icon-btn main" @click="audio.toggle()">{{ player.playing ? '⏸' : '▶' }}</button>
        <button class="icon-btn" title="下一集" @click="player.next().catch(()=>{})">⏭</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.bp-cover { width: 44px; height: 44px; border-radius: 8px; overflow: hidden; cursor: pointer; flex-shrink: 0; }
.bp-cover :deep(img), .bp-cover :deep(.cover-fallback) { width: 100%; height: 100%; }
</style>
