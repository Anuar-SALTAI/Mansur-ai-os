import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  publicDir: false,
  build: { assetsInlineLimit: 0 },
  envDir: false,
  envPrefix: [],
})
