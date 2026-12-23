// Packaged builds have no scripted Touch ID. Start with auto-lock off in the throwaway profile.
const { app } = require('electron')
Object.defineProperty(app, 'isPackaged', { value: true })
require('node:fs').writeFileSync(require('node:path').join(process.env.TASTY_DESK_HOME, 'state.json'), '{"lock":{"enabled":false}}', { flag: 'wx' })
import('../out/main/index.js')
