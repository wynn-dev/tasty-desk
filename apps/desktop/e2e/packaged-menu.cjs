// Packaged builds have no scripted Touch ID. Start with auto-lock off in the throwaway profile.
const { app } = require('electron')
Object.defineProperty(app, 'isPackaged', { value: true })
// A packaged build quits when started with remote debugging, which is how Playwright drives this one: hide its switch.
const hasSwitch = app.commandLine.hasSwitch.bind(app.commandLine)
app.commandLine.hasSwitch = (name) => !name.startsWith('remote-debugging-') && hasSwitch(name)
require('node:fs').writeFileSync(require('node:path').join(process.env.TASTY_DESK_HOME, 'state.json'), '{"lock":{"enabled":false}}', { flag: 'wx' })
import('../out/main/index.js')
