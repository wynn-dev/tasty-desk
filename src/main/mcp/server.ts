import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { AgentPermission } from '@shared/types'
import { gateRequest } from './security'
import { callTool, listTools, type ToolContext } from './tools'

export const MAX_BODY_BYTES = 256 * 1024

export interface McpHttpOptions {
  port: number
  /** Current token; read on every request so regenerating takes effect at once. */
  token(): string | null
  permissions(): Record<AgentPermission, boolean>
  context: ToolContext
  version: string
}

const INSTRUCTIONS =
  'Tasty Desk: tools for a tastytrade account. Orders act on the account selected in the app. ' +
  'Only tools the user enabled are listed. Order tools may wait up to 60 s for the user to approve in the app.'

function plain(res: ServerResponse, status: number, message: string) {
  if (res.headersSent) return
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }))
}

function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > limit) return reject(Object.assign(new Error('Body too large'), { status: 413 }))
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > limit) {
        reject(Object.assign(new Error('Body too large'), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/** Local MCP endpoint: http://127.0.0.1:<port>/mcp, stateless, JSON responses. */
export class McpHttpServer {
  private http: HttpServer | null = null

  constructor(private opts: McpHttpOptions) {}

  get port() {
    return this.opts.port
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const http = createServer((req, res) => void this.onRequest(req, res))
      http.requestTimeout = 120_000
      http.headersTimeout = 10_000
      const onError = (e: NodeJS.ErrnoException) => {
        http.close()
        reject(
          e.code === 'EADDRINUSE'
            ? new Error(`Port ${this.opts.port} is already in use. Pick another port.`)
            : e.code === 'EACCES'
              ? new Error(`Not allowed to listen on port ${this.opts.port}.`)
              : e
        )
      }
      http.once('error', onError)
      // Loopback only: never reachable from the network.
      http.listen({ port: this.opts.port, host: '127.0.0.1', exclusive: true }, () => {
        http.off('error', onError)
        http.on('error', (e) => console.error('[mcp] server error', e))
        this.http = http
        resolve()
      })
    })
  }

  stop(): Promise<void> {
    const http = this.http
    this.http = null
    if (!http) return Promise.resolve()
    return new Promise((resolve) => {
      http.close(() => resolve())
      http.closeAllConnections()
    })
  }

  private async onRequest(req: IncomingMessage, res: ServerResponse) {
    try {
      const gate = gateRequest(req, this.opts.port, this.opts.token())
      if (gate) {
        if (gate.status === 401) res.setHeader('www-authenticate', 'Bearer')
        if (gate.status === 405) res.setHeader('allow', 'POST')
        // Drain nothing: just answer and close.
        res.setHeader('connection', 'close')
        return plain(res, gate.status, gate.message)
      }
      let body: unknown
      try {
        const raw = await readBody(req, MAX_BODY_BYTES)
        body = JSON.parse(raw.toString('utf8'))
      } catch (e) {
        const status = (e as { status?: number }).status ?? 400
        return plain(res, status, status === 413 ? 'Request body too large' : 'Invalid JSON')
      }

      const abort = new AbortController()
      res.on('close', () => abort.abort())
      const server = this.mcpServer(abort.signal)
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
      res.on('close', () => {
        void transport.close()
        void server.close()
      })
      await server.connect(transport)
      await transport.handleRequest(req, res, body)
    } catch (e) {
      console.error('[mcp] request failed', e)
      plain(res, 500, 'Internal error')
    }
  }

  private mcpServer(signal: AbortSignal) {
    const server = new Server(
      { name: 'tasty-desk', title: 'Tasty Desk', version: this.opts.version },
      { capabilities: { tools: { listChanged: false } }, instructions: INSTRUCTIONS }
    )
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listTools(this.opts.permissions()) }))
    server.setRequestHandler(CallToolRequestSchema, async (req) =>
      callTool(this.opts.context, req.params.name, req.params.arguments ?? {}, signal)
    )
    return server
  }
}
