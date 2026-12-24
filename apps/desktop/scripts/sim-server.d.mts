export interface Pairing {
  code: string
  url: string
  link: string
  fingerprint?: string
  permissions: string[]
  expiresAt: string
}

export interface SimServer {
  url: string
  configDir: string
  log(): string
  /** One-time pairing for the given permissions ("all" or "read,preview,..."). */
  pair(permissions?: string): Pairing
  /** Run a tdsrv command against this server's config. */
  cli(args: string[]): string
  /** Stop and start the same server (same config, data and port). */
  restart(): Promise<void>
  stop(): Promise<void>
}

export function startSimServer(opts?: {
  readOnly?: boolean
  preload?: string
  env?: Record<string, string>
  startArgs?: string[]
  initArgs?: string[]
  setup?: (cli: (args: string[]) => string) => void
}): Promise<SimServer>
