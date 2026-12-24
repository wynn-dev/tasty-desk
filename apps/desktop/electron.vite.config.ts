import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { join, resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import type { Plugin } from 'vite'
import { packageDir, thirdPartyNotices } from '../../scripts/notices'

const shared = { '@shared': resolve(import.meta.dirname, 'src/shared') }
// Workspace packages ship TypeScript sources: bundle them instead of loading them at runtime.
const workspace = ['@tasty-desk/core', '@tasty-desk/protocol', '@tasty-desk/charts']

/** Every file in the app so far. The three parts below are built one after the other, each adding its own. */
const bundled = new Set<string>()
/** Writes out/THIRD-PARTY-NOTICES.txt, which electron-builder.yml puts in the app's resources, beside Electron's and Chromium's own. */
const notices: Plugin = {
  name: 'third-party-notices',
  generateBundle(_options, output) {
    const here = import.meta.dirname
    // Not in the bundle but packaged as it is (ws), with what it needs.
    const addPackage = (name: string, from: string) => {
      const dir = packageDir(name, from)
      const manifest = join(dir, 'package.json')
      if (bundled.has(manifest)) return
      bundled.add(manifest)
      for (const dependency of Object.keys(JSON.parse(readFileSync(manifest, 'utf8')).dependencies ?? {})) addPackage(dependency, dir)
    }
    for (const chunk of Object.values(output)) {
      if (chunk.type !== 'chunk') continue
      for (const id of Object.keys(chunk.modules)) {
        // The bundler's own helpers, such as "\0rolldown/runtime.js".
        const helper = /^\0(rolldown|vite)\//.exec(id)?.[1]
        const vite = packageDir('vite', here)
        if (helper) bundled.add(join(helper === 'vite' ? vite : packageDir(helper, vite), 'package.json'))
        else bundled.add(id.replace(/^\0/, '').replace(/\?.*$/, ''))
      }
      for (const name of [...chunk.imports, ...chunk.dynamicImports])
        if (!(name in output) && !isBuiltin(name) && !/^electron(\/|$)/.test(name)) addPackage(/^(@[^/]+\/)?[^/]+/.exec(name)![0], here)
    }
    mkdirSync(join(here, 'out'), { recursive: true })
    writeFileSync(join(here, 'out/THIRD-PARTY-NOTICES.txt'), thirdPartyNotices('Tasty Desk for Mac', bundled))
  }
}

export default defineConfig({
  main: {
    plugins: [notices],
    resolve: { alias: shared },
    build: { externalizeDeps: { exclude: workspace }, sourcemap: true }
  },
  preload: {
    plugins: [notices],
    resolve: { alias: shared },
    build: {
      externalizeDeps: false,
      // Sandboxed preloads must be CommonJS scripts.
      rolldownOptions: { output: { format: 'cjs', entryFileNames: '[name].cjs' } }
    }
  },
  renderer: {
    resolve: { alias: { ...shared, '@renderer': resolve(import.meta.dirname, 'src/renderer/src') } },
    plugins: [react(), notices],
    // Minified: less to parse on the first launch after an update (V8's code cache covers later ones).
    build: { target: 'chrome140', sourcemap: true, minify: true }
  }
})
