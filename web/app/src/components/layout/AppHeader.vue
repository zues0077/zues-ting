<script setup>
import { useAuthStore } from '../../stores/auth.js'
const auth = useAuthStore()
</script>

<template>
  <header class="app-header">
    <div class="inner">
      <RouterLink to="/" class="logo">
        <span class="logo-mark">♪</span>
        <span>zues-ting</span>
      </RouterLink>
      <nav class="nav">
        <RouterLink to="/" exact-active-class="active">发现</RouterLink>
        <RouterLink to="/find" active-class="active">搜索</RouterLink>
        <RouterLink to="/shelf" active-class="active">书架</RouterLink>
      </nav>
      <div class="header-right">
        <span class="muted" style="font-size:12px" v-if="!auth.enabled">未启用鉴权</span>
        <button class="btn ghost sm" v-if="auth.token" @click="auth.logout()">退出</button>
      </div>
    </div>
  </header>
</template>
