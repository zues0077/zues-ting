import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import { router } from './router/index.js'
import { useAuthStore } from './stores/auth.js'
import { usePlayerStore } from './stores/player.js'
import { initAudio } from './composables/useAudio.js'
import { onUnauthorized } from './api/client.js'
import './styles/theme.css'

const app = createApp(App)
const pinia = createPinia()
app.use(pinia)

const auth = useAuthStore()
auth.restore()
const player = usePlayerStore()
player.restore()
initAudio()

onUnauthorized(() => {
  auth.onUnauthorized()
})

// 登录态下拉服务端播放设置（autoNext / defaultRate）；登录成功后也拉一次
if (auth.token) player.applyServerSettings()
if (auth.token && auth.tokenType === 'bearer') auth.me().catch(() => {})

auth.probe().finally(() => {
  app.use(router)
  app.mount('#app')
  // 有 token 的会话再校验一次，失效则回登录页
  if (auth.token) {
    auth.me().then(ok => {
      if (!ok && auth.enabled) router.replace({ name: auth.isAdmin ? 'discover' : 'discover' })
    }).catch(() => {})
  }
})
