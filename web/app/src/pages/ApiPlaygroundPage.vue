<script setup>
import { ref, computed } from 'vue'
import { gateway } from '../api/client.js'

// 接口目录：选中后自动填参数模板
const APIS = [
  { key: 'healthz', name: 'GET /healthz', desc: '健康检查（免认证）', path: '/healthz', params: [] },
  { key: 'sources', name: 'GET /sources', desc: '音源列表', path: '/sources', params: [] },
  { key: 'search', name: 'GET /search', desc: '搜书', path: '/search',
    params: [{ k: 'source', ph: 'lrts', req: true }, { k: 'q', ph: '白眉大侠', req: true }, { k: 'page', ph: '1' }] },
  { key: 'chapters', name: 'GET /chapters', desc: '章节目录', path: '/chapters',
    params: [{ k: 'book_id', ph: 'lrts:24186919', req: true }] },
  { key: 'audio', name: 'GET /audio', desc: '取音频直链', path: '/audio',
    params: [{ k: 'chapter_id', ph: 'lrts:2418691900000001|24186919|1', req: true }, { k: 'redirect', ph: '' }] },
]

const sel = ref(APIS[0])
const form = ref({})
const sending = ref(false)
const result = ref(null) // { status, ms, headers, body, ok }
const history = ref([])

function pick(a) {
  sel.value = a
  result.value = null
  form.value = Object.fromEntries(a.params.map(p => [p.k, '']))
}

const qs = computed(() => {
  const sp = new URLSearchParams()
  for (const p of sel.value.params) {
    const v = (form.value[p.k] || '').trim()
    if (v) sp.set(p.k, v)
  }
  const s = sp.toString()
  return s ? '?' + s : ''
})

async function send() {
  sending.value = true
  result.value = null
  const url = sel.value.path + qs.value
  const t0 = performance.now()
  try {
    const res = await fetch(url)
    const text = await res.text()
    let body = text
    try { body = JSON.stringify(JSON.parse(text), null, 2) } catch {}
    result.value = {
      status: res.status, ok: res.ok, ms: Math.round(performance.now() - t0), body,
      contentType: res.headers.get('content-type') || '',
    }
    history.value.unshift({ url, status: res.status, ms: result.value.ms })
    if (history.value.length > 20) history.value.pop()
  } catch (e) {
    result.value = { status: 0, ok: false, ms: Math.round(performance.now() - t0), body: '网络错误: ' + e.message, contentType: '' }
  }
  sending.value = false
}

function audioUrl() {
  try { return JSON.parse(result.value.body)?.url || '' } catch { return '' }
}
</script>

<template>
  <div class="page container">
    <div class="section-title"><h2>API 调试台</h2></div>

    <div class="pg-layout">
      <div class="pg-side">
        <button v-for="a in APIS" :key="a.key" class="pg-item" :class="{ on: sel.key === a.key }" @click="pick(a)">
          <span class="pg-name">{{ a.name }}</span>
          <span class="muted" style="font-size:11px">{{ a.desc }}</span>
        </button>
      </div>

      <div class="pg-main">
        <div class="pg-url">{{ sel.name.split(' ')[0] }} <code>/{{ sel.path.replace(/^\//, '') }}<template v-if="qs">{{ qs }}</template></code></div>
        <div class="pg-form" v-if="sel.params.length">
          <div v-for="p in sel.params" :key="p.k" class="pg-field">
            <label :class="{ req: p.req }">{{ p.k }}</label>
            <input v-model="form[p.k]" :placeholder="p.ph || '（可留空）'" @keyup.enter="send" />
          </div>
        </div>
        <button class="btn primary" :disabled="sending" @click="send">{{ sending ? '请求中…' : '发送' }}</button>

        <div v-if="result" class="pg-result" :class="{ bad: !result.ok }">
          <div class="pg-status">
            <span :class="result.ok ? 'ok' : 'bad'">{{ result.status || 'ERR' }}</span>
            <span class="muted">{{ result.ms }}ms · {{ result.contentType }}</span>
          </div>
          <pre>{{ result.body }}</pre>
          <a v-if="audioUrl()" :href="audioUrl()" target="_blank" class="btn sm">打开音频直链验证</a>
        </div>

        <div v-if="history.length" class="pg-hist">
          <div class="muted" style="font-size:12px;margin-bottom:6px">最近请求</div>
          <div v-for="(h, i) in history" :key="i" class="pg-hist-row">
            <span :class="h.status < 400 ? 'ok' : 'bad'">{{ h.status }}</span>
            <code>{{ h.url }}</code>
            <span class="muted">{{ h.ms }}ms</span>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.pg-layout { display: grid; grid-template-columns: 220px 1fr; gap: 16px; }
.pg-side { display: flex; flex-direction: column; gap: 6px; }
.pg-item { display: flex; flex-direction: column; gap: 2px; text-align: left; background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; color: var(--text); cursor: pointer; }
.pg-item.on { border-color: var(--brand); }
.pg-name { font-size: 13px; font-weight: 600; }
.pg-url { font-size: 13px; margin-bottom: 12px; word-break: break-all; }
.pg-url code { background: var(--bg-3); padding: 2px 8px; border-radius: 6px; }
.pg-form { display: flex; flex-direction: column; gap: 8px; margin-bottom: 12px; }
.pg-field { display: flex; gap: 8px; align-items: center; }
.pg-field label { width: 90px; font-size: 12px; font-family: Consolas, monospace; flex-shrink: 0; }
.pg-field label.req::after { content: " *"; color: var(--red); }
.pg-field input { flex: 1; background: var(--bg-3); border: 1px solid var(--border); color: var(--text); padding: 8px 10px; border-radius: 8px; font-size: 13px; outline: none; }
.pg-result { margin-top: 14px; background: #0a0b14; border: 1px solid var(--border); border-radius: 10px; padding: 12px; }
.pg-status { display: flex; gap: 10px; align-items: center; margin-bottom: 8px; font-size: 13px; }
.ok { color: var(--green); }
.bad { color: var(--red); }
.pg-result pre { font-size: 11px; max-height: 50vh; overflow: auto; white-space: pre-wrap; word-break: break-all; margin: 0 0 8px; color: var(--text-2); }
.pg-hist { margin-top: 16px; }
.pg-hist-row { display: flex; gap: 8px; font-size: 11px; padding: 3px 0; align-items: center; }
.pg-hist-row code { flex: 1; word-break: break-all; }
@media (max-width: 720px) { .pg-layout { grid-template-columns: 1fr; } }
</style>
