<script setup>
import { computed } from 'vue'
import { useAuthStore } from '../../stores/auth.js'
const auth = useAuthStore()
const isAdmin = computed(() => auth.isAdmin || !auth.enabled)
// 管理区子导航：总览/日志/调试台/用户/设置
const adminTabs = [
  { to: '/admin', label: '总览' },
  { to: '/admin/logs', label: '日志中心' },
  { to: '/admin/api', label: 'API 调试台' },
  { to: '/admin/users', label: '用户' },
  { to: '/admin/settings', label: '设置' },
]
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
        <RouterLink to="/history" active-class="active">历史</RouterLink>
        <RouterLink v-if="isAdmin" to="/admin" active-class="active">管理</RouterLink>
      </nav>
      <div class="header-right">
        <span v-if="auth.enabled && auth.token" class="user-chip">
          {{ auth.username || '用户' }}<span v-if="auth.isAdmin" class="role-tag">管理员</span>
        </span>
        <button class="btn ghost sm" v-if="auth.token" @click="auth.logout()">退出</button>
      </div>
    </div>
    <div class="admin-tabs" v-if="isAdmin && $route.path.startsWith('/admin')">
      <div class="inner">
        <RouterLink v-for="t in adminTabs" :key="t.to" :to="t.to" exact-active-class="active" class="admin-tab">{{ t.label }}</RouterLink>
      </div>
    </div>
  </header>
</template>

<style scoped>
.admin-tabs { border-top: 1px solid var(--border); background: rgba(255,255,255,.02); }
.admin-tabs .inner { display: flex; gap: 4px; }
.admin-tab { padding: 8px 14px; font-size: 13px; color: var(--text-2); border-radius: 8px 8px 0 0; }
.admin-tab:hover { color: var(--text); }
.admin-tab.active { color: var(--brand); font-weight: 600; }
.user-chip { font-size: 12px; color: var(--text-2); display: inline-flex; align-items: center; gap: 5px; }
.role-tag { font-size: 10px; padding: 1px 6px; border-radius: 999px; background: var(--brand); color: #fff; }
</style>
