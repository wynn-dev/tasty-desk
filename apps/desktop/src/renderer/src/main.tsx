import { createRoot } from 'react-dom/client'
import 'dockview-react/dist/styles/dockview.css'
import './styles.css'
import { tasty } from './api'
import { App } from './App'
import './looks.css' // after the panels' own sheets, which it changes
import { initLook } from './look'
import { initAppStores } from './store/app'
import { perfCounters } from './store/quotes'
import { guardSelectAll, guardUndo } from './undo'

async function boot() {
  initLook()
  guardUndo()
  guardSelectAll()
  // One round trip for the layout and the data of the first frame (cached or live).
  const init = await initAppStores()
  if (init.perf) startPerfProbe()
  createRoot(document.getElementById('root')!).render(<App init={init} />)
}

/** Opt-in (TASTY_PERF=1) renderer instrumentation used by benchmarks. */
function startPerfProbe() {
  let frames = 0
  let longTasks = 0
  const loop = () => {
    frames++
    requestAnimationFrame(loop)
  }
  requestAnimationFrame(loop)
  try {
    new PerformanceObserver((l) => (longTasks += l.getEntries().length)).observe({ entryTypes: ['longtask'] })
  } catch {
    /* unsupported */
  }
  let last = performance.now()
  setInterval(() => {
    const now = performance.now()
    const dt = (now - last) / 1000
    last = now
    tasty.reportRendererPerf({ fps: Math.round(frames / dt), longTasks, patchApplyMs: perfCounters.patchApplyMs / dt })
    frames = 0
    longTasks = 0
    perfCounters.patchApplyMs = 0
  }, 2000)
}

void boot()
