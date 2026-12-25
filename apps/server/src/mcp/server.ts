import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { blankSecrets } from '@tasty-desk/core'
import type { AgentPermission } from '@tasty-desk/core/types'
import { gateRequest } from './security'
import { callTool, listTools, type ToolContext } from './tools'

export const MAX_BODY_BYTES = 256 * 1024

export interface McpHandlerOptions {
  /** Current token; read on every request so regenerating takes effect at once. */
  token(): string | null
  permissions(): Record<AgentPermission, boolean>
  /** Tools for the agent holding this token: a call acts as the agent it was admitted as, or not at all */
  context(token: string): ToolContext
  version: string
  /** Host header values to accept, or null to skip the check (TLS / proxy setups) */
  allowedHosts(): string[] | null
  allowedOrigins(): string[]
}

const INSTRUCTIONS =
  'Tasty Desk: tools for a tastytrade account. Orders act on the account selected on the Tasty Desk server. ' +
  'Only tools the owner enabled are listed. Order tools may wait up to 60 s for the owner to approve on a paired device.'

function plain(status: number, message: string, extra: Record<string, string> = {}) {
  return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra }
  })
}

async function readBody(req: Request, limit: number): Promise<string> {
  const declared = Number(req.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > limit) throw Object.assign(new Error('Body too large'), { status: 413 })
  if (!req.body) return ''
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      void reader.cancel()
      throw Object.assign(new Error('Body too large'), { status: 413 })
    }
    chunks.push(value)
  }
  return new TextDecoder().decode(Buffer.concat(chunks))
}

/** Stateless MCP endpoint (Streamable HTTP, JSON responses) served at /mcp. */
export class McpHandler {
  constructor(private opts: McpHandlerOptions) {}

  async handle(req: Request): Promise<Response> {
    try {
      const token = this.opts.token()
      const url = new URL(req.url)
      const gate = gateRequest(
        {
          method: req.method,
          path: url.pathname,
          host: req.headers.get('host'),
          origin: req.headers.get('origin'),
          authorization: req.headers.get('authorization')
        },
        { token, allowedHosts: this.opts.allowedHosts(), allowedOrigins: this.opts.allowedOrigins() }
      )
      if (gate) {
        const extra: Record<string, string> = { connection: 'close' }
        if (gate.status === 401) extra['www-authenticate'] = 'Bearer'
        if (gate.status === 405) extra.allow = 'POST'
        return plain(gate.status, gate.message, extra)
      }
      // Bound before the body is read: the token may change while it arrives.
      const context = this.opts.context(token!)
      let body: unknown
      try {
        body = JSON.parse(await readBody(req, MAX_BODY_BYTES))
      } catch (e) {
        const status = (e as { status?: number }).status ?? 400
        return plain(status, status === 413 ? 'Request body too large' : 'Invalid JSON')
      }
      const abort = new AbortController()
      req.signal?.addEventListener('abort', () => abort.abort())
      const server = this.mcpServer(context, abort.signal)
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
      await server.connect(transport)
      try {
        // A tool's answer can carry tastytrade's own error text: no token it repeats reaches the agent.
        const res = await transport.handleRequest(req, { parsedBody: body })
        return new Response(blankSecrets(await res.text()) || null, { status: res.status, headers: res.headers })
      } finally {
        void transport.close()
        void server.close()
      }
    } catch (e) {
      console.error('[mcp] request failed', blankSecrets(String((e as Error)?.stack ?? e)))
      return plain(500, 'Internal error')
    }
  }

  private mcpServer(context: ToolContext, signal: AbortSignal) {
    const server = new Server(
      { name: 'tasty-desk', title: 'Tasty Desk', version: this.opts.version },
      { capabilities: { tools: { listChanged: false } }, instructions: INSTRUCTIONS }
    )
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listTools(this.opts.permissions()) }))
    server.setRequestHandler(CallToolRequestSchema, async (req) => callTool(context, req.params.name, req.params.arguments ?? {}, signal))
    return server
  }
}
