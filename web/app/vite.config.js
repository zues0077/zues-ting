import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

// 产物直接输出到 web/app/dist，由后端托管
export default defineConfig({
  base: '/',
  plugins: [vue()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    // 开发期把网关接口代理过来，前端统一走同源相对路径
    proxy: {
      '/healthz': 'http://127.0.0.1:9599',
      '/sources': 'http://127.0.0.1:9599',
      '/search': 'http://127.0.0.1:9599',
      '/chapters': 'http://127.0.0.1:9599',
      '/audio': 'http://127.0.0.1:9599',
      '/api': 'http://127.0.0.1:9599',
    },
  },
})
