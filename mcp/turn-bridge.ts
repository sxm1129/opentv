import { request, type IncomingMessage } from 'node:http';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { DEFAULT_MCP_TOOL_TIMEOUT_SEC } from '../server/mcp/hosts.ts';

export function studioTurnEndpoint(raw?: string): URL | undefined {
  if (!raw) return;
  const url = URL.parse(raw);
  const params = url?.searchParams ?? new URLSearchParams(raw.split('?')[1]);
  if (!params.has('turn')) return;
  if (!url || url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || url.username || url.password || url.hash || url.pathname !== '/mcp' || url.searchParams.size !== 1
    || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(url.searchParams.get('turn') ?? '')) {
    throw new Error('Invalid Studio MCP turn endpoint.');
  }
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
  return url;
}

// A Studio-launched CLI may use its preinstalled stdio launcher. Forward to
// the owning Studio process so it checks the live turn before every tool.
// A stale binding must never start a separate, unrestricted local executor.
export async function startTurnBridge(url: URL, { desktop, token = desktop?.token, dshPanel }: {
  desktop?: { token?: string; check(): Promise<void>; message: string };
  token?: string;
  dshPanel?: boolean;
}): Promise<void> {
  const stdio = new StdioServerTransport();
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (dshPanel) headers['X-OpenTV-Host'] = 'dsh';
  if (token) headers.Authorization = 'Bearer ' + token;
  const pending = new Set<Promise<void>>();
  let ready = Promise.resolve();
  let unavailable = false;
  const disconnected = new AbortController();
  const isMutation = (message: JSONRPCMessage) => 'method' in message && message.method === 'tools/call' &&
    (message.params?.name === 'opentv_run_node' || message.params?.name === 'opentv_import_asset');

  async function exchange(message?: JSONRPCMessage): Promise<IncomingMessage> {
    await desktop?.check();
    return new Promise((resolve, reject) => {
      // Direct loopback connection. Never follow a redirect, inherit a proxy
      // or automatically replay a tool whose result is unknown.
      const timeout = AbortSignal.timeout(message ? DEFAULT_MCP_TOOL_TIMEOUT_SEC * 1000 : 1000);
      const req = request(url, {
        method: message ? 'POST' : 'DELETE', headers, agent: false,
        signal: message && isMutation(message) && (desktop || dshPanel)
          ? AbortSignal.any([timeout, disconnected.signal]) : timeout,
      }, resolve);
      req.once('error', reject);
      req.end(message && JSON.stringify(message));
    });
  }

  async function forward(message: JSONRPCMessage): Promise<void> {
    try {
      if (unavailable) throw new Error();
      const response = await exchange(message);
      let text = '';
      for await (const part of response.setEncoding('utf8')) text += part;
      const status = response.statusCode ?? 0;
      if (status === 202 && !('id' in message)) {
        const session = response.headers['mcp-session-id'];
        if (typeof session === 'string') headers['Mcp-Session-Id'] = session;
        return;
      }
      if (!status || status >= 500 || (status >= 300 && status < 400)) throw new Error();
      const reply = JSON.parse(text);
      if (reply?.jsonrpc !== '2.0' || !('id' in message)) throw new Error();
      const hasValidError = !!reply.error && typeof reply.error === 'object'
        && Number.isInteger(reply.error.code) && typeof reply.error.message === 'string'
        && !('result' in reply);
      // HTTP can reject a request before parsing its JSON-RPC ID (e.g. 413).
      if (hasValidError && reply.id === null) reply.id = message.id;
      if (reply.id !== message.id) throw new Error();
      if (status >= 400 && status < 500) {
        if (!hasValidError) throw new Error();
        await stdio.send(reply);
        return;
      }
      if (status !== 200 && !hasValidError) throw new Error();
      const session = response.headers['mcp-session-id'];
      if (typeof session === 'string') headers['Mcp-Session-Id'] = session;
      if ('method' in message && message.method === 'initialize' && reply.result) {
        headers['Mcp-Protocol-Version'] = reply.result.protocolVersion;
      }
      await stdio.send(reply);
    } catch {
      if (disconnected.signal.aborted) return;
      unavailable = true;
      if ('id' in message) await stdio.send({
        jsonrpc: '2.0', id: message.id,
        error: {
          code: -32000, message: desktop?.message ?? 'Studio turn unavailable or expired. Verify task state before retrying.',
          ...(isMutation(message) ? { data: { retryable: false, retryAction: 'check_state' } } : {}),
        },
      });
    }
  }

  stdio.onmessage = message => {
    const work = ready.then(() => forward(message));
    // Serialize the handshake, but let clients query jobs during long renders.
    if ('method' in message && ['initialize', 'notifications/initialized'].includes(message.method)) ready = work;
    pending.add(work);
    void work.finally(() => pending.delete(work));
  };
  process.stdin.once('end', async () => {
    disconnected.abort();
    await Promise.all(pending);
    if (headers['Mcp-Session-Id']) await exchange().then(r => r.resume()).catch(() => {}); // fail-open: best-effort MCP session shutdown after stdin EOF
  });
  await stdio.start();
}
