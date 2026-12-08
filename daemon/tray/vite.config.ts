import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '../..')

// Tauri dev server talks to this URL (see tauri.conf.json devUrl)
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  resolve: {
    dedupe: ['react', 'react-dom'],
    alias: {
      react: path.resolve(here, 'node_modules/react'),
      'react-dom': path.resolve(here, 'node_modules/react-dom'),
    },
  },
  server: {
    port: 1420,
    strictPort: true,
    host: '127.0.0.1',
    fs: {
      allow: [repoRoot],
    },
  },
  build: {
    outDir: 'dist',
    target: 'es2022',
    minify: !process.env.TAURI_ENV_DEBUG,
    sourcemap: !!process.env.TAURI_ENV_DEBUG,
  },
})
