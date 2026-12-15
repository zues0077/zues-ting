import { defineStore } from 'pinia'
import { usePlayerStore } from './player.js'

export const useAuthStore = defineStore('auth', {  state: () => ({
    user: '',
    token: '', // btoa(user:pass)
    ready: false,
    enabled: true,
    error: '',
  }),
  getters: {
    loggedIn: (s) => !!s.token || !s.enabled,
    authorization: (s) => s.token ? 'Basic ' + s.token : '',
  },
  actions: {
    restore() {
      const token = sessionStorage.getItem('zt_auth_token')
      const user = sessionStorage.getItem('zt_auth_user') || ''
      if (token) { this.token = token; this.user = user }
      const disabled = sessionStorage.getItem('zt_auth_disabled') === '1'
      if (disabled) this.enabled = false
    },
    async probe() {
      // 探测服务端是否启用鉴权：免认证的 /healthz 一定 200；
      // /sources 若 401 说明启用鉴权，200 说明未启用
      try {
        const r = await fetch('/sources')
        if (r.status === 200) {
          this.enabled = false
          sessionStorage.setItem('zt_auth_disabled', '1')
        } else if (r.status === 401) {
          this.enabled = true
          sessionStorage.removeItem('zt_auth_disabled')
        }
      } catch {}
      this.ready = true
    },
    async login(user, pass) {
      this.error = ''
      const token = btoa(unescape(encodeURIComponent(user + ':' + pass)))
      // 用 /sources 验证凭证
      try {
        const r = await fetch('/sources', { headers: { Authorization: 'Basic ' + token } })
        if (!r.ok) { this.error = '账号或密码错误'; return false }
      } catch (e) {
        this.error = '连接失败: ' + e.message
        return false
      }
      this.user = user
      this.token = token
      sessionStorage.setItem('zt_auth_token', token)
      sessionStorage.setItem('zt_auth_user', user)
      // 登录成功后同步服务端播放设置
      try { usePlayerStore().applyServerSettings() } catch {}
      return true
    },
    logout() {
      this.token = ''
      this.user = ''
      sessionStorage.removeItem('zt_auth_token')
      sessionStorage.removeItem('zt_auth_user')
    },
    onUnauthorized() {
      this.token = ''
      sessionStorage.removeItem('zt_auth_token')
    },
  },
})
