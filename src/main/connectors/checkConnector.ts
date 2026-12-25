import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import type { Connector } from '../../shared/botConnector';
import { isConnectorUrl } from '../../shared/botConnector';
import type { ConnectorCheckResult } from '../../shared/connectorCheck';
import { withoutHiddenText } from '../../shared/botTextScan';

/** The status with which a service refused who asks, if that is what it did. */
function refusal(error: unknown): 401 | 403 | undefined {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  if (code === 403) return 403;
  return code === 401 || error instanceof UnauthorizedError ? 401 : undefined;
}

/** The tool itself, or what it was given, was at fault: the service took the
 *  call. A timeout, a closed connection and every other HTTP status are not. */
function toolsOwnError(error: unknown): boolean {
  if (error instanceof McpError) return error.code !== ErrorCode.RequestTimeout && error.code !== ErrorCode.ConnectionClosed;
  return !!error && typeof error === 'object' && 'code' in error && error.code === 400;
}

/** HTTP discovery only: never launch a stdio executable. Calls no tool but
 *  `tryTool`, and that only when the service marks it as reading: with no
 *  arguments, to learn whether it takes the sign-in (ConnectorService.tryTool). */
export async function checkConnector(
  connector: Connector,
  headers: Record<string, string>,
  signal?: AbortSignal,
  timeoutMs = 10_000,
  tryTool?: string,
): Promise<ConnectorCheckResult> {
  if (connector.transport !== 'http') return { status: 'unsupported' };
  if (!connector.remote || !isConnectorUrl(connector.remote.url)) return { status: 'failed' };
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) controller.abort();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  const url = new URL(connector.remote.url);
  const client = new Client({ name: 'wmux-connector-check', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers },
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 100, maxReconnectionDelay: 100, reconnectionDelayGrowFactor: 1 },
    fetch: async (input, init) => {
      // Never follow redirects with a connection's stored headers. The SDK's
      // HTTP transport only needs this endpoint for initialization/discovery.
      if (new URL(input instanceof Request ? input.url : String(input)).href !== url.href) throw new Error('Unexpected endpoint');
      const response = await fetch(input, { ...init, redirect: 'error', signal: controller.signal });
      if (!response.body) return response;
      let bytes = 0;
      const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, stream) {
          bytes += chunk.byteLength;
          if (bytes > 2 * 1024 * 1024) { stream.error(new Error('Discovery response too large')); return; }
          stream.enqueue(chunk);
        },
      }));
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    },
  });
  try {
    await client.connect(transport, { timeout: timeoutMs });
    const names = new Set<string>();
    // Not only reading, in any entry of that name.
    const others = new Set<string>();
    const titles = new Map<string, string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 16; page++) {
      const result = await client.listTools(cursor ? { cursor } : {}, { signal: controller.signal, timeout: timeoutMs });
      for (const tool of result.tools) {
        if (tool.name.length > 128 || names.size >= 1024) return { status: 'failed' };
        names.add(tool.name);
        if (tool.annotations?.readOnlyHint !== true || tool.annotations.destructiveHint === true) others.add(tool.name);
        const title = withoutHiddenText(tool.title ?? tool.annotations?.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
        if (title) titles.set(tool.name, title);
      }
      cursor = result.nextCursor;
      if (!cursor && tryTool && names.has(tryTool) && !others.has(tryTool)) {
        await client.callTool({ name: tryTool, arguments: {} }, undefined, { signal: controller.signal, timeout: timeoutMs }).catch((error: unknown) => {
          // Without what it needs the tool may well fail, and that says nothing.
          // No answer, a refusal or a broken one: then it was not tried.
          if (!toolsOwnError(error)) throw error;
        });
      }
      if (!cursor) return { status: 'ready', toolCount: names.size, toolNames: [...names], readOnlyToolNames: [...names].filter((n) => !others.has(n)), ...(titles.size > 0 ? { toolTitles: Object.fromEntries(titles) } : {}), checkedAt: Date.now() };
      if (cursors.has(cursor)) return { status: 'failed' };
      cursors.add(cursor);
    }
    return { status: 'failed' };
  } catch (error) {
    if (timedOut) return { status: 'timeout' };
    const refused = refusal(error);
    if (refused) return { status: 'auth-required', ...(refused === 403 ? { forbidden: true as const } : {}) };
    // Do not return/log server error bodies, endpoints, or credential values.
    return { status: 'failed' };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    controller.abort();
    await client.close().catch(() => undefined);
  }
}
