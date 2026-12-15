<script setup>
import { ref } from 'vue'
import { useAuthStore } from '../../stores/auth.js'

const auth = useAuthStore()
const user = ref('')
const pass = ref('')
const busy = ref(false)

async function submit() {
  if (!user.value || !pass.value) { auth.error = '请输入账号和密码'; return }
  busy.value = true
  await auth.login(user.value, pass.value)
  busy.value = false
}
</script>

<template>
  <div class="login-mask">
    <div class="login-box">
      <h1>zues-ting</h1>
      <div class="tip">在线听书 · 请输入网关账号密码</div>
      <input v-model="user" placeholder="账号" autocomplete="username" @keyup.enter="submit" />
      <input v-model="pass" type="password" placeholder="密码" autocomplete="current-password" @keyup.enter="submit" />
      <button class="btn primary" :disabled="busy" @click="submit">{{ busy ? '登录中…' : '登录' }}</button>
      <div class="err">{{ auth.error }}</div>
      <div class="tip" style="margin:8px 0 0">凭证仅保存在当前浏览器会话中</div>
    </div>
  </div>
</template>
