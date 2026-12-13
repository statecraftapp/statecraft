import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '../..')
const sharedPublic = path.resolve(repoRoot, 'public')

/**
 * Copy only `public/fonts/` into the build. The root `public/` folder also
 * holds the canvas's scripts and the web app's icons, which the desktop app
 * does not use.
 */
export function copySharedFonts(): Plugin {
  let outDir = ''
  return {
    name: 'statecraft-copy-shared-fonts',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir)
    },
    writeBundle() {
      fs.cpSync(path.join(sharedPublic, 'fonts'), path.join(outDir, 'fonts'), { recursive: true })
    },
  }
}

// Tauri dev server talks to this URL (see tauri.conf.json devUrl)
export default defineConfig({
  plugins: [react(), copySharedFonts()],
  clearScreen: false,
  // The shared interface stylesheet (`src/ui/Root/global.css`) imports
  // `/fonts/fonts.css`, and the fonts it names are served from `/fonts/`.
  // Both live in the repo's root `public/` folder. The build copies only
  // `fonts/`: see `copySharedFonts`.
  publicDir: sharedPublic,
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
    copyPublicDir: false,
  },
})
