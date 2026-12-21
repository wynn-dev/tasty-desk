import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'

const shared = { '@shared': resolve(import.meta.dirname, 'src/shared') }
// Workspace packages ship TypeScript sources: bundle them instead of loading them at runtime.
const workspace = ['@tasty-desk/core', '@tasty-desk/protocol', '@tasty-desk/charts']

export default defineConfig({
  main: {
    resolve: { alias: shared },
    build: { externalizeDeps: { exclude: workspace }, sourcemap: true }
  },
  preload: {
    resolve: { alias: shared },
    build: {
      externalizeDeps: false,
      // Sandboxed preloads must be CommonJS scripts.
      rolldownOptions: { output: { format: 'cjs', entryFileNames: '[name].cjs' } }
    }
  },
  renderer: {
    resolve: { alias: { ...shared, '@renderer': resolve(import.meta.dirname, 'src/renderer/src') } },
    plugins: [react()],
    // Minified: less to parse on the first launch after an update (V8's code cache covers later ones).
    build: { target: 'chrome140', sourcemap: true, minify: true }
  }
})
