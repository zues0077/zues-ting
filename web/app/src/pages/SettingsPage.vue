<script setup>
import { ref, onMounted } from 'vue'
import { api } from '../api/client.js'

const settings = ref(null)
const saving = ref(false)
const message = ref('')

async function load() {
  try {
    const r = await api.settings()
    settings.value = r.settings || {}
  } catch (e) { message.value = e.message }
}

async function save() {
  saving.value = true
  message.value = ''
  try {
    const r = await api.saveSettings({
      playback: settings.value.playback || {},
      ui: settings.value.ui || {},
      network: settings.value.network || {},
    })
    settings.value = r.settings
    message.value = '已保存'
  } catch (e) { message.value = e.message }
  saving.value = false
}

onMounted(load)
</script>

<template>
  <div class="page container">
    <div class="section-title"><h2>设置</h2><button class="btn primary sm" :disabled="saving || !settings" @click="save">{{ saving ? '保存中…' : '保存' }}</button></div>
    <div v-if="message" class="msg">{{ message }}</div>
    <div v-if="!settings" class="muted">加载中…</div>

    <template v-else>
      <section class="set-group">
        <h3>播放</h3>
        <label class="row">
          <span>自动连播<span class="muted" style="font-size:11px;margin-left:6px">一章播完自动下一章</span></span>
          <input type="checkbox" v-model="settings.playback.autoNext" />
        </label>
        <label class="row">
          <span>默认倍速</span>
          <select v-model.number="settings.playback.defaultRate">
            <option :value="0.75">0.75x</option><option :value="1">1x</option><option :value="1.25">1.25x</option>
            <option :value="1.5">1.5x</option><option :value="1.75">1.75x</option><option :value="2">2x</option>
          </select>
        </label>
        <label class="row">
          <span>记忆播放位置<span class="muted" style="font-size:11px;margin-left:6px">续播时跳到上次进度</span></span>
          <input type="checkbox" v-model="settings.playback.rememberPosition" />
        </label>
      </section>

      <section class="set-group">
        <h3>界面</h3>
        <label class="row">
          <span>显示封面</span>
          <input type="checkbox" v-model="settings.ui.showCover" />
        </label>
      </section>

      <section class="set-group">
        <h3>网络</h3>
        <label class="row">
          <span>请求超时（毫秒）</span>
          <input type="number" v-model.number="settings.network.timeoutMs" min="3000" max="60000" step="1000" />
        </label>
        <label class="row">
          <span>失败重试次数</span>
          <input type="number" v-model.number="settings.network.retry" min="0" max="5" />
        </label>
      </section>
    </template>
  </div>
</template>

<style scoped>
.msg { background: var(--bg-3); border: 1px solid var(--border); border-radius: 10px; padding: 8px 14px; font-size: 13px; margin-bottom: 12px; }
.set-group { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius); padding: 16px 18px; margin-bottom: 14px; max-width: 560px; }
.set-group h3 { font-size: 14px; margin: 0 0 10px; }
.row { display: flex; justify-content: space-between; align-items: center; padding: 8px 0; font-size: 14px; gap: 12px; }
.row select, .row input[type="number"] { background: var(--bg-3); border: 1px solid var(--border); color: var(--text); padding: 7px 10px; border-radius: 8px; outline: none; width: 130px; }
.row input[type="checkbox"] { width: 18px; height: 18px; accent-color: var(--brand); }
</style>
