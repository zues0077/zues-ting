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

auth.probe().finally(() => {
  app.use(router)
  app.mount('#app')
})
