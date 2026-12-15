<script setup>
import { ref, onMounted, computed } from 'vue'
import { adminApi } from '../api/client.js'

const plugins = ref([])
const githubConfigured = ref(false)
const loading = ref(true)
const busy = ref('') // 当前操作的插件id或动作
const message = ref('')
const probeStatus = ref(null)
const updates = ref(null)
const selectedConfig = ref(null) // {id, schema, config}
const logs = ref([])

const badges = { green: '● 正常', yellow: '● 关注', red: '● 异常', unknown: '○ 未检测' }

async function load() {
  loading.value = true
  try {
    const r = await adminApi.plugins()
    plugins.value = r.plugins || []
    githubConfigured.value = !!r.githubConfigured
  } catch (e) { message.value = e.message }
  loading.value = false
}

async function loadProbe() {
  try { probeStatus.value = await adminApi.probeStatus(true) } catch {}
}

async function runProbe(id) {
  busy.value = id || 'all'
  message.value = ''
  try {
    const r = id ? await adminApi.probePlugin(id) : await adminApi.probeAll()
    message.value = id ? `探活完成：${r.status}` : `已启动全量探活`
    await Promise.all([load(), loadProbe()])
  } catch (e) { message.value = e.message }
  busy.value = ''
}

async function toggle(id, enabled) {
  busy.value = id
  try { await adminApi.setPluginState(id, enabled); message.value = `${id} 已${enabled ? '启用' : '禁用'}`; await load() }
  catch (e) { message.value = e.message }
  busy.value = ''
}

async function reload(id) {
  busy.value = id
  try { await adminApi.reloadPlugin(id); message.value = `${id} 已重载`; await load() }
  catch (e) { message.value = e.message }
  busy.value = ''
}

async function openConfig(id) {
  busy.value = id
  try { selectedConfig.value = { id, ...(await adminApi.getConfig(id)) } }
  catch (e) { message.value = e.message }
  busy.value = ''
}

async function saveConfig() {
  const c = selectedConfig.value
  if (!c) return
  busy.value = c.id
  try {
    const r = await adminApi.saveConfig(c.id, c.config)
    selectedConfig.value = { id: c.id, ...r }
    message.value = `${c.id} 配置已保存并重载`
    await load()
  } catch (e) { message.value = e.message }
  busy.value = ''
}

async function checkUpdates() {
  busy.value = 'updates'
  try {
    updates.value = await adminApi.checkUpdates()
    const n = Object.keys(updates.value.changes || {}).length
    message.value = n ? `发现 ${n} 个插件有更新` : '全部已是最新'
  } catch (e) { message.value = e.message }
  busy.value = ''
}

async function applyUpdates() {
  const ids = Object.keys(updates.value?.changes || {})
  if (!ids.length) return
  busy.value = 'apply'
  try {
    const r = await adminApi.applyUpdates(ids)
    message.value = r.results.map(x => `${x.id}: ${x.message}`).join('；')
    await Promise.all([load(), checkUpdates()])
  } catch (e) { message.value = e.message }
  busy.value = ''
}

async function loadLogs() {
  try { logs.value = (await adminApi.logs({ limit: 100 })).items || [] } catch {}
}

async function clearLogs() {
  try { await adminApi.clearLogs(); logs.value = [] } catch {}
}

onMounted(async () => { await Promise.all([load(), loadProbe(), loadLogs()]) })

const probeOf = (id) => plugins.value.find(p => p.id === id)?.probe || 'unknown'
</script>

<template>
  <div class="page container">
    <div class="section-title"><h2>插件管理</h2><span class="sub">{{ plugins.length }} 个插件</span></div>

    <div v-if="message" class="admin-msg">{{ message }}</div>

    <div class="admin-toolbar">
      <button class="btn sm" @click="runProbe(null)" :disabled="busy==='all'">{{ busy==='all' ? '检测中…' : '全部探活' }}</button>
      <button class="btn sm" @click="checkUpdates" :disabled="busy==='updates'">{{ busy==='updates' ? '检查中…' : '检查更新' }}</button>
      <button class="btn sm" @click="load">刷新</button>
      <span class="muted" v-if="!githubConfigured" style="font-size:12px">未配置 GITHUB_TOKEN，更新功能不可用</span>
    </div>

    <div v-if="loading" class="state">加载中…</div>
    <div v-else class="plugin-list">
      <div v-for="p in plugins" :key="p.id" class="plugin-card">
        <div class="pc-head">
          <div>
            <strong>{{ p.name }}</strong>
            <span class="muted" style="font-size:12px;margin-left:8px">{{ p.id }} · v{{ p.version }}</span>
          </div>
          <span class="probe-badge" :class="p.probe">{{ badges[p.probe] || badges.unknown }}</span>
        </div>
        <div class="muted" style="font-size:12px;margin:6px 0">{{ (p.capabilities||[]).join(' · ') }}</div>
        <div v-if="p.error" style="color:var(--red);font-size:12px">{{ p.error }}</div>
        <div class="pc-actions">
          <button class="btn sm" :disabled="busy===p.id" @click="toggle(p.id, !p.enabled)">{{ p.enabled ? '禁用' : '启用' }}</button>
          <button class="btn sm" :disabled="busy===p.id" @click="runProbe(p.id)">探活</button>
          <button class="btn sm" :disabled="busy===p.id" @click="reload(p.id)">重载</button>
          <button class="btn sm" :disabled="busy===p.id" @click="openConfig(p.id)">配置</button>
        </div>
        <div v-if="probeStatus?.items?.find(x=>x.id===p.id)?.stages" class="pc-stages">
          <span v-for="(st, name) in probeStatus.items.find(x=>x.id===p.id).stages" :key="name"
            :class="st.ok ? 'ok' : 'bad'">
            {{ name }} {{ st.skipped ? '跳过' : (st.ok ? st.ms+'ms' : '失败') }}
          </span>
        </div>
      </div>
    </div>

    <!-- 更新差异 -->
    <div v-if="updates" class="admin-section">
      <h3>更新检查</h3>
      <div v-if="!Object.keys(updates.changes||{}).length" class="muted" style="font-size:13px">全部已是最新</div>
      <div v-for="(ch, id) in updates.changes" :key="id" class="update-row">
        <strong>{{ id }}</strong> v{{ ch.version }}
        <span class="muted" style="font-size:12px">新增 {{ ch.added.length }} · 修改 {{ ch.modified.length }}</span>
      </div>
      <button class="btn primary sm" v-if="Object.keys(updates.changes||{}).length" @click="applyUpdates" :disabled="busy==='apply'">
        {{ busy==='apply' ? '更新中…' : '应用全部更新' }}
      </button>
    </div>

    <!-- 日志 -->
    <div class="admin-section">
      <div class="section-title" style="margin-bottom:10px">
        <h3>运行日志</h3>
        <button class="btn sm" @click="loadLogs">刷新</button>
        <button class="btn sm" @click="clearLogs">清空</button>
      </div>
      <div class="log-box">
        <div v-for="(l, i) in logs" :key="i" class="log-row" :class="l.level">
          <span class="log-ts">{{ new Date(l.ts).toLocaleTimeString() }}</span>
          <span class="log-src">[{{ l.source }}]</span>
          <span>{{ l.msg }}</span>
        </div>
        <div v-if="!logs.length" class="muted" style="font-size:12px">暂无日志</div>
      </div>
    </div>

    <!-- 配置弹窗 -->
    <div v-if="selectedConfig" class="modal-mask" @click.self="selectedConfig=null">
      <div class="modal">
        <div class="section-title"><h3>{{ selectedConfig.id }} 配置</h3><button class="btn sm" @click="selectedConfig=null">关闭</button></div>
        <div v-for="(prop, key) in selectedConfig.schema?.properties || {}" :key="key" class="cfg-field">
          <label>{{ prop.title || key }}</label>
          <input v-if="prop['x-encrypted'] || prop.format==='secret' || prop.format==='password'"
                 type="password" v-model="selectedConfig.config[key]" :placeholder="prop.placeholder || (selectedConfig.config[key] ? '已设置，留空不改' : '')" />
          <input v-else-if="prop.type==='integer' || prop.type==='number'" type="number"
                 v-model.number="selectedConfig.config[key]" :min="prop.minimum" :max="prop.maximum" />
          <select v-else-if="prop.enum" v-model="selectedConfig.config[key]">
            <option v-for="o in prop.enum" :key="o" :value="o">{{ o }}</option>
          </select>
          <input v-else type="text" v-model="selectedConfig.config[key]" :placeholder="prop.placeholder || ''" />
          <div v-if="prop.description" class="muted" style="font-size:11px">{{ prop.description }}</div>
        </div>
        <div v-if="!Object.keys(selectedConfig.schema?.properties || {}).length" class="muted" style="font-size:12px">
          该插件无配置项（schema 为空）。当前值：
          <pre style="white-space:pre-wrap;font-size:11px">{{ JSON.stringify(selectedConfig.config, null, 2) }}</pre>
        </div>
        <button class="btn primary" @click="saveConfig" :disabled="busy===selectedConfig.id" style="margin-top:16px">
          {{ busy===selectedConfig.id ? '保存中…' : '保存并重载' }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.admin-msg { background: var(--bg-3); border: 1px solid var(--border); border-radius: 10px; padding: 10px 14px; font-size: 13px; margin-bottom: 14px; }
.admin-toolbar { display: flex; gap: 8px; align-items: center; margin-bottom: 18px; flex-wrap: wrap; }
.admin-section { margin-top: 30px; }
.admin-section h3 { font-size: 16px; margin: 0 0 12px; }
.plugin-list { display: grid; gap: 12px; }
.plugin-card { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius); padding: 16px; }
.pc-head { display: flex; justify-content: space-between; align-items: center; }
.probe-badge { font-size: 12px; padding: 3px 10px; border-radius: 999px; background: var(--bg-3); }
.probe-badge.green { color: var(--green); }
.probe-badge.yellow { color: var(--accent); }
.probe-badge.red { color: var(--red); }
.pc-actions { display: flex; gap: 8px; margin-top: 12px; flex-wrap: wrap; }
.pc-stages { display: flex; gap: 12px; margin-top: 10px; font-size: 11px; }
.pc-stages .ok { color: var(--green); }
.pc-stages .bad { color: var(--red); }
.update-row { display: flex; gap: 10px; align-items: center; padding: 8px 0; border-bottom: 1px solid var(--border); font-size: 13px; }
.log-box { background: #0a0b14; border: 1px solid var(--border); border-radius: 10px; padding: 12px; max-height: 320px; overflow-y: auto; font-family: Consolas, monospace; font-size: 11px; }
.log-row { display: flex; gap: 8px; padding: 2px 0; color: var(--text-2); }
.log-row.warn { color: var(--accent); }
.log-row.error { color: var(--red); }
.log-ts { color: var(--text-3); flex-shrink: 0; }
.log-src { color: var(--brand); flex-shrink: 0; }
.modal-mask { position: fixed; inset: 0; z-index: 120; background: rgba(0,0,0,.65); display: grid; place-items: center; padding: 20px; }
.modal { width: 100%; max-width: 460px; max-height: 80vh; overflow-y: auto; background: var(--card); border: 1px solid var(--border); border-radius: 16px; padding: 22px; }
.cfg-field { margin-bottom: 14px; }
.cfg-field label { display: block; font-size: 13px; margin-bottom: 5px; }
.cfg-field input, .cfg-field select { width: 100%; background: var(--bg-3); border: 1px solid var(--border); color: var(--text); padding: 9px 11px; border-radius: 8px; outline: none; }
</style>
