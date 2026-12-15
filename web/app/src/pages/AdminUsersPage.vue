<script setup>
import { ref, onMounted } from 'vue'
import { usersApi, adminApi } from '../api/client.js'

const users = ref([])
const plugins = ref([])
const loading = ref(true)
const message = ref('')
const error = ref('')
const editing = ref(null) // null | 新用户 {username:'',password:'',role:'user',sources:[]}
const busy = ref('')

async function load() {
  loading.value = true
  error.value = ''
  try {
    const [u, pl] = await Promise.all([usersApi.list(), adminApi.plugins().catch(() => ({ plugins: [] }))])
    users.value = u.users || []
    plugins.value = pl.plugins || []
  } catch (e) { error.value = e.message }
  loading.value = false
}

const roleLabel = (r) => r === 'admin' ? '管理员' : '普通用户'
const sourceNames = (ids) => {
  if (!ids || !ids.length) return '—'
  return ids.map(id => plugins.value.find(p => p.id === id)?.name || id).join('、')
}

function openCreate() {
  editing.value = { id: null, username: '', password: '', role: 'user', sources: [] }
  message.value = ''
}
function openEdit(u) {
  editing.value = { id: u.id, username: u.username, password: '', role: u.role, sources: [...(u.sources || [])], _orig: u }
  message.value = ''
}
function closeForm() { editing.value = null }
function toggleSource(id) {
  if (!editing.value) return
  const arr = editing.value.sources
  const i = arr.indexOf(id)
  if (i >= 0) arr.splice(i, 1); else arr.push(id)
}

async function save() {
  const f = editing.value
  if (!f) return
  busy.value = 'save'
  message.value = ''
  try {
    if (!f.id) {
      await usersApi.create({ username: f.username, password: f.password, role: f.role, sources: f.sources })
      message.value = `已创建用户 ${f.username}`
    } else {
      const patch = { role: f.role, sources: f.sources }
      if (f.username !== f._orig.username) patch.username = f.username
      if (f.password) patch.password = f.password
      await usersApi.update(f.id, patch)
      message.value = `已保存 ${f.username}`
    }
    editing.value = null
    await load()
  } catch (e) {
    message.value = ''
    alert(e.message || '保存失败')
  }
  busy.value = ''
}

async function removeUser(u) {
  if (!confirm(`确定删除用户「${u.username}」？其书架、进度与历史将被一起删除（数据目录不会自动清理）。`)) return
  busy.value = u.id
  try {
    await usersApi.remove(u.id)
    message.value = `已删除 ${u.username}`
    await load()
  } catch (e) { alert(e.message || '删除失败') }
  busy.value = ''
}

onMounted(load)
</script>

<template>
  <div class="page container">
    <div class="section-title">
      <h2>账号管理</h2>
      <span class="sub">{{ users.length }} 个账号</span>
    </div>
    <div class="users-toolbar">
      <button class="btn primary sm" @click="openCreate">＋ 新建账号</button>
      <button class="btn sm" @click="load">刷新</button>
    </div>
    <div v-if="message" class="msg">{{ message }}</div>
    <div v-if="error" class="msg err">{{ error }}</div>

    <div v-if="loading" class="state">加载中…</div>
    <div v-else class="user-list">
      <div v-for="u in users" :key="u.id" class="user-card">
        <div class="u-head">
          <div class="u-name">
            <strong>{{ u.username }}</strong>
            <span class="role-badge" :class="u.role">{{ roleLabel(u.role) }}</span>
          </div>
          <div class="u-actions">
            <button class="btn sm" :disabled="busy === u.id" @click="openEdit(u)">编辑</button>
            <button class="btn sm danger" :disabled="busy === u.id" @click="removeUser(u)">删除</button>
          </div>
        </div>
        <div class="u-meta">
          <span class="muted">可访问音源：</span>
          <span v-if="u.role === 'admin'" class="muted">全部（管理员）</span>
          <span v-else>{{ sourceNames(u.sources) }}</span>
        </div>
        <div class="u-meta muted">{{ u.id }} · 创建于 {{ u.createdAt ? new Date(u.createdAt).toLocaleDateString() : '—' }}</div>
      </div>
      <div v-if="!users.length" class="state">暂无账号</div>
    </div>

    <!-- 新建/编辑弹窗 -->
    <div v-if="editing" class="modal-mask" @click.self="closeForm">
      <div class="modal">
        <div class="section-title">
          <h3>{{ editing.id ? '编辑账号' : '新建账号' }}</h3>
          <button class="btn sm" @click="closeForm">关闭</button>
        </div>
        <div class="field">
          <label>用户名</label>
          <input v-model="editing.username" placeholder="用户名" autocomplete="off" />
        </div>
        <div class="field">
          <label>{{ editing.id ? '新密码（留空不修改）' : '密码' }}</label>
          <input v-model="editing.password" type="password" :placeholder="editing.id ? '留空则保持原密码' : '初始密码'" autocomplete="new-password" />
        </div>
        <div class="field">
          <label>角色</label>
          <select v-model="editing.role">
            <option value="user">普通用户</option>
            <option value="admin">管理员</option>
          </select>
          <div class="muted" style="font-size:11px;margin-top:4px">管理员可进入「管理」区（插件/日志/用户/设置）</div>
        </div>
        <div class="field" v-if="editing.role !== 'admin'">
          <label>可访问音源（普通用户）</label>
          <div class="src-list">
            <label v-for="p in plugins" :key="p.id" class="src-item">
              <input type="checkbox" :checked="editing.sources.includes(p.id)" @change="toggleSource(p.id)" />
              <span>{{ p.name }} <span class="muted">({{ p.id }})</span></span>
            </label>
            <div v-if="!plugins.length" class="muted" style="font-size:12px">暂无可用音源</div>
          </div>
          <div class="muted" style="font-size:11px;margin-top:4px">未勾选任何音源 = 该用户无法搜索/播放</div>
        </div>
        <div class="modal-actions">
          <button class="btn primary" :disabled="busy === 'save'" @click="save">{{ busy === 'save' ? '保存中…' : '保存' }}</button>
          <button class="btn ghost" @click="closeForm">取消</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.users-toolbar { display: flex; gap: 8px; margin-bottom: 16px; }
.msg { background: var(--bg-3); border: 1px solid var(--border); border-radius: 10px; padding: 9px 14px; font-size: 13px; margin-bottom: 12px; }
.msg.err { color: var(--red); }
.user-list { display: grid; gap: 12px; }
.user-card { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius); padding: 14px 16px; }
.u-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
.u-name { display: flex; align-items: center; gap: 8px; font-size: 15px; }
.role-badge { font-size: 11px; padding: 2px 8px; border-radius: 999px; background: var(--bg-3); color: var(--text-2); }
.role-badge.admin { background: var(--brand); color: #fff; }
.u-actions { display: flex; gap: 6px; }
.btn.danger { color: var(--red); }
.u-meta { font-size: 12px; margin-top: 7px; }
.modal-mask { position: fixed; inset: 0; z-index: 120; background: rgba(0,0,0,.65); display: grid; place-items: center; padding: 20px; }
.modal { width: 100%; max-width: 440px; max-height: 84vh; overflow-y: auto; background: var(--card); border: 1px solid var(--border); border-radius: 16px; padding: 22px; }
.field { margin-bottom: 14px; }
.field label { display: block; font-size: 13px; margin-bottom: 5px; }
.field input, .field select { width: 100%; background: var(--bg-3); border: 1px solid var(--border); color: var(--text); padding: 9px 11px; border-radius: 8px; outline: none; }
.field input:focus, .field select:focus { border-color: var(--brand); }
.src-list { display: grid; gap: 6px; padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg-2); }
.src-item { display: flex; align-items: center; gap: 8px; font-size: 13px; cursor: pointer; }
.src-item input { width: 15px; height: 15px; accent-color: var(--brand); }
.modal-actions { display: flex; gap: 8px; margin-top: 16px; }
</style>
