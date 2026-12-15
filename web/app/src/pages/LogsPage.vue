<script setup>
import { ref, onMounted, onBeforeUnmount, computed } from 'vue'
import { adminApi } from '../api/client.js'

const logs = ref([])            // 倒序展示：最新在上
const live = ref(false)
const busy = ref(false)
const fLevel = ref('')
const fSource = ref('')
const fText = ref('')
const limit = 200
const MAX_KEEP = 3000
const noMore = ref(false)
let prevCursor = 0 // 服务端返回的往早翻游标(seq)

const levelClass = { info: '', warn: 'warn', error: 'error' }
const sources = computed(() => [...new Set(logs.value.map(l => l.source))].sort())

function matches(l) {
  if (fLevel.value && l.level !== fLevel.value) return false
  if (fSource.value && l.source !== fSource.value) return false
  if (fText.value && !l.msg.toLowerCase().includes(fText.value.toLowerCase())) return false
  return true
}
const shown = computed(() => logs.value.filter(matches))

async function loadInitial() {
  busy.value = true
  try {
    const r = await adminApi.logs({ limit })
    logs.value = (r.items || []).slice().reverse()
    prevCursor = r.prevCursor || 0
    noMore.value = (r.items || []).length < limit
  } catch {}
  busy.value = false
}

async function loadEarlier() {
  if (!logs.value.length || noMore.value || !prevCursor) return
  busy.value = true
  try {
    const r = await adminApi.logs({ limit, before: prevCursor })
    const older = (r.items || []).slice().reverse()
    logs.value = logs.value.concat(older)
    if (r.prevCursor) prevCursor = r.prevCursor
    noMore.value = older.length < limit
  } catch {}
  busy.value = false
}

let stream = null
function startLive() {
  if (stream) return
  stream = adminApi.logsStream(
    item => {
      logs.value.unshift(item)
      if (logs.value.length > MAX_KEEP) logs.value.length = MAX_KEEP
    },
    () => { /* 断开时 EventSource 自动重连 */ },
  )
  live.value = true
}
function stopLive() { if (stream) { stream.close(); stream = null } live.value = false }

function clearAll() {
  adminApi.clearLogs().then(() => { logs.value = []; noMore.value = true }).catch(() => {})
}

onMounted(loadInitial)
onBeforeUnmount(() => { if (stream) stream.close() })
</script>

<template>
  <div class="page container">
    <div class="section-title">
      <h2>日志中心</h2>
      <button class="btn sm" :class="{ primary: live }" @click="live ? stopLive() : startLive()">
        {{ live ? '实时监听中 · 停止' : '实时监听' }}
      </button>
      <button class="btn sm" @click="loadInitial">刷新</button>
      <button class="btn sm" @click="clearAll">清空</button>
    </div>

    <div class="toolbar">
      <select v-model="fLevel" class="inp">
        <option value="">全部级别</option><option value="info">info</option><option value="warn">warn</option><option value="error">error</option>
      </select>
      <select v-model="fSource" class="inp">
        <option value="">全部来源</option><option v-for="s in sources" :key="s" :value="s">{{ s }}</option>
      </select>
      <input v-model="fText" class="inp grow" placeholder="关键字过滤…" />
      <span class="muted" style="font-size:12px">{{ shown.length }} 条</span>
    </div>

    <div class="log-box">
      <div v-if="noMore && logs.length" class="muted" style="text-align:center;padding:4px 0">已到最早</div>
      <button v-else-if="logs.length" class="btn sm more" :disabled="busy" @click="loadEarlier">{{ busy ? '加载中…' : '加载更早' }}</button>
      <div v-for="(l, i) in shown" :key="l.ts + '-' + i" class="log-row" :class="levelClass[l.level]">
        <span class="log-ts">{{ new Date(l.ts).toLocaleTimeString() }}</span>
        <span class="log-lv">{{ l.level }}</span>
        <span class="log-src">[{{ l.source }}]</span>
        <span class="log-msg">{{ l.msg }}</span>
      </div>
      <div v-if="!logs.length" class="muted" style="padding:8px">暂无日志</div>
    </div>
  </div>
</template>

<style scoped>
.toolbar { display: flex; gap: 8px; margin-bottom: 12px; align-items: center; flex-wrap: wrap; }
.inp { background: var(--bg-3); border: 1px solid var(--border); color: var(--text); padding: 8px 10px; border-radius: 8px; font-size: 13px; outline: none; }
.grow { flex: 1; min-width: 160px; }
.log-box { background: #0a0b14; border: 1px solid var(--border); border-radius: 10px; padding: 12px; max-height: 68vh; overflow-y: auto; font-family: Consolas, monospace; font-size: 11px; }
.log-row { display: flex; gap: 8px; padding: 2px 0; color: var(--text-2); }
.log-row.warn { color: var(--accent); }
.log-row.error { color: var(--red); }
.log-ts { color: var(--text-3); flex-shrink: 0; }
.log-lv { width: 34px; flex-shrink: 0; opacity: .7; }
.log-src { color: var(--brand); flex-shrink: 0; }
.log-msg { white-space: pre-wrap; word-break: break-all; }
.more { display: block; margin: 0 auto 8px; }
</style>
