import { defineStore } from 'pinia'
import { usePlayerStore } from './player.js'

const TOKEN_KEY = 'zt_token'
const USER_KEY = 'zt_user'
// 保留旧 Basic 会话 key 做向后兼容读取
const LEGACY_TOKEN_KEY = 'zt_auth_token'
const LEGACY_USER_KEY = 'zt_auth_user'

export const useAuthStore = defineStore('auth', {
  state: () => ({
    user: null, // { id, username, role, sources }
    token: '', // Bearer token（新）或旧 Basic base64（兼容）
    tokenType: '', // 'bearer' | 'basic'
    ready: false,
    enabled: true,
    error: '',
  }),
  getters: {
    loggedIn: (s) => !s.enabled || !!s.token,
    isAdmin: (s) => !!s.user && s.user.role === 'admin',
    username: (s) => s.user?.username || localStorage.getItem('zt_auth_user') || '',
    authorization: (s) => {
      if (!s.token) return ''
      return s.tokenType === 'basic' ? 'Basic ' + s.token : 'Bearer ' + s.token
    },
  },
  actions: {
    restore() {
      const token = localStorage.getItem(TOKEN_KEY) || sessionStorage.getItem(TOKEN_KEY) || ''
      let user = null
      try { user = JSON.parse(localStorage.getItem(USER_KEY) || sessionStorage.getItem(USER_KEY) || 'null') } catch {}
      if (token) {
        this.token = token
        this.tokenType = 'bearer'
        this.user = user
      } else {
        // 旧版 Basic 会话（sessionStorage）
        const legacy = sessionStorage.getItem(LEGACY_TOKEN_KEY) || ''
        if (legacy) {
          this.token = legacy
          this.tokenType = 'basic'
          this.user = { id: '', username: sessionStorage.getItem(LEGACY_USER_KEY) || '', role: 'admin', sources: [] }
        }
      }
      const disabled = sessionStorage.getItem('zt_auth_disabled') === '1'
      if (disabled) this.enabled = false
    },
    async probe() {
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
    // 验证 token 是否有效并刷新用户信息（/api/auth/me）
    async me() {
      if (!this.token || this.tokenType !== 'bearer') return !!this.token
      try {
        const r = await fetch('/api/auth/me', { headers: { Authorization: 'Bearer ' + this.token } })
        if (r.ok) {
          const d = await r.json()
          if (d.user) {
            this.user = d.user
            this._persistUser()
          }
          return true
        }
        if (r.status === 401) { this.logout(); return false }
      } catch {}
      return !!this.token
    },
    _persistUser() {
      const s = JSON.stringify(this.user || null)
      try {
        if (localStorage.getItem(TOKEN_KEY)) localStorage.setItem(USER_KEY, s)
        else sessionStorage.setItem(USER_KEY, s)
      } catch {}
    },
    async login(username, password, remember = true) {
      this.error = ''
      try {
        const r = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password }),
        })
        const d = await r.json().catch(() => ({}))
        if (!r.ok) { this.error = d.error || '账号或密码错误'; return false }
        this.token = d.token
        this.tokenType = 'bearer'
        this.user = d.user || null
        const store = remember ? localStorage : sessionStorage
        try { store.setItem(TOKEN_KEY, d.token) } catch {}
        this._persistUser()
        // 清理旧 Basic 会话
        sessionStorage.removeItem(LEGACY_TOKEN_KEY)
        sessionStorage.removeItem(LEGACY_USER_KEY)
        try { usePlayerStore().applyServerSettings() } catch {}
        return true
      } catch (e) {
        this.error = '连接失败: ' + e.message
        return false
      }
    },
    logout() {
      if (this.token && this.tokenType === 'bearer') {
        fetch('/api/auth/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + this.token } }).catch(() => {})
      }
      this.token = ''
      this.tokenType = ''
      this.user = null
      try {
        localStorage.removeItem(TOKEN_KEY); localStorage.removeItem(USER_KEY)
        sessionStorage.removeItem(TOKEN_KEY); sessionStorage.removeItem(USER_KEY)
        sessionStorage.removeItem(LEGACY_TOKEN_KEY); sessionStorage.removeItem(LEGACY_USER_KEY)
      } catch {}
    },
    onUnauthorized() {
      this.token = ''
      this.tokenType = ''
      try {
        localStorage.removeItem(TOKEN_KEY); localStorage.removeItem(USER_KEY)
        sessionStorage.removeItem(TOKEN_KEY); sessionStorage.removeItem(USER_KEY)
      } catch {}
    },
  },
})
