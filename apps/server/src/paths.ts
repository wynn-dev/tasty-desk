import { homedir } from 'node:os'
import { join } from 'node:path'

const isRoot = () => typeof process.getuid === 'function' && process.getuid() === 0

/**
 * Default config directory. `--config <dir>` or TDSRV_HOME override it.
 * - Linux: ~/.config/tdsrv (root: /etc/tdsrv)
 * - macOS: ~/Library/Application Support/tdsrv
 */
export function defaultConfigDir(): string {
  if (process.env.TDSRV_HOME) return process.env.TDSRV_HOME
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'tdsrv')
  if (isRoot()) return '/etc/tdsrv'
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'tdsrv')
}

/**
 * Default data directory (database, audit log, candle cache).
 * - Linux: ~/.local/share/tdsrv (root: /var/lib/tdsrv)
 * - macOS: <config dir>/data
 */
export function defaultDataDir(configDir: string): string {
  if (process.env.TDSRV_HOME) return join(process.env.TDSRV_HOME, 'data')
  if (process.platform === 'darwin') return join(configDir, 'data')
  if (isRoot()) return '/var/lib/tdsrv'
  return join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'tdsrv')
}

export const CONFIG_FILE = 'config.json'
export const MASTER_KEY_FILE = 'master.key'
export const DB_FILE = 'tdsrv.db'
/** the simulator's own data folder, inside the data folder */
export const SIMULATOR_DIR = 'simulator'
/** space kept for cancels on a full disk */
export const RESERVE_FILE = 'disk-reserve'
/** locked by the one server running on a data folder */
export const LOCK_FILE = 'server.lock'
/** written by a running server: pid and the URL it actually listens on */
export const RUNTIME_FILE = 'server.json'
/** written by `service install`: exactly what it created */
export const SERVICE_MANIFEST = 'service.json'
