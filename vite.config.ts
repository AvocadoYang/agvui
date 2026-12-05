import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    // 開發時把 /api 轉給 agvui-server（server/server.py），可用 AGVUI_API 指定，例如 http://192.168.0.10:8064
    proxy: {
      '/api': { target: process.env.AGVUI_API ?? 'http://localhost:8064', changeOrigin: true },
    },
  },
})
