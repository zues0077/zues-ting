<script setup>
import { ref } from 'vue'
import { useAuthStore } from '../../stores/auth.js'

const auth = useAuthStore()
const user = ref('')
const pass = ref('')
const remember = ref(true)
const busy = ref(false)

async function submit() {
  if (!user.value || !pass.value) { auth.error = '请输入账号和密码'; return }
  busy.value = true
  await auth.login(user.value.trim(), pass.value, remember.value)
  busy.value = false
}
</script>

<template>
  <div class="login-mask">
    <div class="login-box">
      <h1>zues-ting</h1>
      <div class="tip">在线听书 · 请输入账号密码</div>
      <input v-model="user" placeholder="账号" autocomplete="username" @keyup.enter="submit" />
      <input v-model="pass" type="password" placeholder="密码" autocomplete="current-password" @keyup.enter="submit" />
      <label class="remember"><input type="checkbox" v-model="remember" /> 记住登录（7 天）</label>
      <button class="btn primary" :disabled="busy" @click="submit">{{ busy ? '登录中…' : '登录' }}</button>
      <div class="err">{{ auth.error }}</div>
    </div>
  </div>
</template>

<style scoped>
.remember { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--text-2); margin: 2px 0 12px; }
.remember input { width: 14px; height: 14px; accent-color: var(--brand); }
</style>
