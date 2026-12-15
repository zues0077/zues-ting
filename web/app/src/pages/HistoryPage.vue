<script setup>
import { ref, computed, onMounted } from 'vue'
import { useRouter } from 'vue-router'
import { api } from '../api/client.js'
import { formatTime } from '../utils/id.js'

const router = useRouter()
const items = ref([])
const total = ref(0)
const loading = ref(true)
const error = ref('')
const filter = ref('all') // all | finished | unfinished
const pageSize = 50

async function load(append = false) {
  loading.value = true
  error.value = ''
  try {
    const params = { limit: pageSize, offset: append ? items.value.length : 0 }
    if (filter.value === 'finished') params.finished = 1
    else if (filter.value === 'unfinished') params.finished = 0
    const r = await api.history(params)
    items.value = append ? items.value.concat(r.items || []) : (r.items || [])
    total.value = r.total || 0
  } catch (e) { error.value = e.message }
  loading.value = false
}
function setFilter(f) {
  if (filter.value === f) return
  filter.value = f
  load(false)
}
onMounted(() => load(false))

// 按天分组：今天 / 昨天 / 更早（具体日期）
const groups = computed(() => {
  const dayKey = (ts) => {
    const d = new Date(ts)
    return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
  }
  const now = new Date()
  const todayK = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`
  const y = new Date(now.getTime() - 86400000)
  const yK = `${y.getFullYear()}-${y.getMonth() + 1}-${y.getDate()}`
  const map = new Map()
  for (const it of items.value) {
    const ts = it.playedAt || 0
    const k = ts ? dayKey(ts) : 'unknown'
    if (!map.has(k)) map.set(k, { key: k, label: k === todayK ? '今天' : k === yK ? '昨天' : (ts ? k : '未知时间'), items: [] })
    map.get(k).items.push(it)
  }
  return [...map.values()]
})

function go(it) {
  router.push({ name: 'book', params: { id: it.bookId }, query: it.chapterId ? { chapter: it.chapterId } : {} })
}
function pctText(it) {
  return Number.isFinite(it.percent) ? Math.round(it.percent) + '%' : ''
}
function timeOf(ts) {
  if (!ts) return ''
  const d = new Date(ts)
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
}
</script>

<template>
  <div class="page container">
    <div class="section-title">
      <h2>收听历史</h2>
      <span class="sub">共 {{ total }} 条</span>
    </div>
    <div class="chapter-toolbar">
      <button class="chip" :class="{active: filter==='all'}" @click="setFilter('all')">全部</button>
      <button class="chip" :class="{active: filter==='unfinished'}" @click="setFilter('unfinished')">未听完</button>
      <button class="chip" :class="{active: filter==='finished'}" @click="setFilter('finished')">已听完</button>
    </div>

    <div v-if="loading && !items.length" class="state"><span class="spin">◌</span> 加载中…</div>
    <div v-else-if="error" class="state" style="color:var(--red)">{{ error }}</div>
    <template v-else-if="items.length">
      <div v-for="g in groups" :key="g.key" class="history-group">
        <div class="group-label">{{ g.label }}</div>
        <div class="history-list">
          <div v-for="it in g.items" :key="it.chapterId" class="history-row" @click="go(it)">
            <div class="h-main">
              <div class="h-title">{{ it.title || '未命名书籍' }}</div>
              <div class="h-chapter">{{ it.chapterTitle || it.chapterId }}</div>
            </div>
            <div class="h-meta">
              <span v-if="it.finished" class="h-done">已听完</span>
              <span v-else class="h-pct">{{ pctText(it) }}</span>
              <span class="h-time">{{ timeOf(it.playedAt) }}</span>
            </div>
          </div>
        </div>
      </div>
      <div style="text-align:center;margin-top:20px" v-if="items.length < total">
        <button class="btn" :disabled="loading" @click="load(true)">{{ loading ? '加载中…' : '加载更多' }}</button>
      </div>
    </template>
    <div v-else class="state">还没有收听记录</div>
  </div>
</template>

<style scoped>
.history-group { margin-bottom: 22px; }
.group-label { font-size: 13px; color: var(--text-3); margin: 0 0 8px 2px; }
.history-list { display: grid; gap: 2px; }
.history-row {
  display: flex; align-items: center; gap: 12px; padding: 11px 14px; border-radius: 9px;
  cursor: pointer; transition: .12s;
}
.history-row:hover { background: var(--bg-3); }
.h-main { flex: 1; min-width: 0; }
.h-title { font-size: 14px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.h-chapter { font-size: 12px; color: var(--text-3); margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.h-meta { display: flex; align-items: center; gap: 10px; flex-shrink: 0; font-size: 12px; }
.h-pct { color: var(--green); }
.h-done { color: var(--accent-2); }
.h-time { color: var(--text-3); }
</style>
