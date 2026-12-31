// Connections to the configured MCP server. Every mcp.use gets a connection of its own, so that sessions do not mix.
import { AsyncLocalStorage } from 'node:async_hooks';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { Client, StreamableHTTPClientTransport, UnauthorizedError } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { redactor } from './redact.mjs';

/** The largest answer of the server that a method takes. */
export const MAX_ANSWER = 64 * 1024 * 1024;
/** What runs inside of it hears what the library does not tell: tooLarge() for an answer over the limit, ended() when the body of an answer is over, whole or not. */
export const answering = new AsyncLocalStorage();

// An answer comes in the body of its own request; the stream of notifications (GET) has no end and no limit.
async function limitedFetch(url, init) {
  const response = await fetch(url, init), call = answering.getStore();
  if (!call || !response.body || init?.method !== 'POST') return response;
  let size = 0, resumable = false;
  // The library continues a stream whose events have IDs with another request.
  const ended = () => { if (!resumable) call.ended(); };
  const body = response.body.pipeThrough(new TransformStream({flush: ended, cancel: ended, transform(chunk, controller) {
    resumable ||= size === 0 ? /^id:|\nid:/.test(Buffer.from(chunk).toString('latin1')) : Buffer.from(chunk).includes('\nid:');
    if ((size += chunk.byteLength) > MAX_ANSWER) { call.tooLarge(); controller.error(new Error('The answer is too large')); } else controller.enqueue(chunk);
  }}));
  // A Response made by hand has no URL, which the library reads after redirects.
  return Object.defineProperty(new Response(body, response), 'url', {value: response.url});
}

const CONNECT_MS = 30_000;
// Some stdio servers ignore everything before initialize. Agents give a server about 10 s to start, so silence is taken
// for an older revision well before that.
const STDIO_PROBE_MS = 5000;
const STDERR_TAIL = 2048;
const MAX_PAGES = 100;

export class Upstream {
  #store; #oauth; #prior = null;
  /** The last failure, without secrets; null after a success. */
  lastError = null;

  /** @param oauth the AuthProvider for auth: oauth */
  constructor(store, {oauth} = {}) {
    this.#store = store;
    this.#oauth = oauth;
    this.redact = redactor(store);
  }

  #transport(config) {
    const value = ref => this.#store.secret(ref.secret);
    if (config.transport === 'stdio') {
      const env = Object.fromEntries(Object.entries(config.env ?? {}).map(([k, v]) => [k, typeof v === 'string' ? v : value(v)]));
      return new StdioClientTransport({command: config.command, args: config.args, cwd: config.cwd, env: {...process.env, ...env}, stderr: 'pipe', maxBufferSize: MAX_ANSWER});
    }
    const {auth} = config;
    const headers = auth.type === 'bearer' ? {Authorization: `Bearer ${value(auth)}`}
      : auth.type === 'headers' ? Object.fromEntries(Object.entries(auth.headers).map(([k, v]) => [k, value(v)])) : {};
    return new StreamableHTTPClientTransport(new URL(config.url), {fetch: limitedFetch, requestInit: {headers}, ...(auth.type === 'oauth' ? {authProvider: this.#oauth} : {})});
  }

  /**
   * A connected client. Throws not_configured, auth_missing or mcp_unavailable.
   * capabilities: what the client offers to the server, such as elicitation
   */
  async connect({signal, capabilities = {}} = {}) {
    const {config, version} = this.#store;
    if (!config) throw new MethodError('not_configured', 'The MCP connection is not configured');
    const missing = this.#store.missingSecrets;
    if (missing.length) throw this.fail(new MethodError('auth_missing', `Secrets that are not set: ${missing.join(', ')}`));
    const transport = this.#transport(config);
    let stderr = '';
    transport.stderr?.on('data', d => { stderr = (stderr + d).slice(-STDERR_TAIL); });
    const client = new Client({name: 'pappai-app-mcp', version: '1'}, {capabilities, versionNegotiation: {mode: 'auto', ...(config.transport === 'stdio' ? {probe: {timeoutMs: STDIO_PROBE_MS}} : {})}});
    // The era of the server is asked once for each configuration: on stdio the question costs a process.
    const prior = this.#prior?.version === version ? this.#prior.value : undefined;
    let cancel;
    try {
      signal?.throwIfAborted();
      const connecting = client.connect(transport, {signal, timeout: CONNECT_MS, ...(prior ? {prior} : {})});
      // The library notices the signal only between its steps: do not wait, but close whatever it still opens.
      await Promise.race([connecting, new Promise((_, reject) => {
        cancel = () => { reject(signal.reason); connecting.catch(() => {}).then(() => client.close()).catch(() => {}); };
        signal?.addEventListener('abort', cancel, {once: true});
      })]);
    } catch (e) {
      await client.close().catch(() => {});
      if (signal?.aborted) throw signal.reason;
      this.#prior = null;
      if (e instanceof MethodError) throw this.fail(e);
      if (e instanceof UnauthorizedError) throw this.fail(new MethodError('auth_missing', 'The server requires signing in'));
      const detail = stderr.trim();
      throw this.fail(new MethodError('mcp_unavailable', this.redact(`Cannot connect to the MCP server: ${e.message}${detail ? `\n${detail}` : ''}`)));
    } finally { if (cancel) signal?.removeEventListener('abort', cancel); }
    this.#prior = {version, value: client.getProtocolEra() === 'modern' ? {kind: 'modern', discover: client.getDiscoverResult()} : {kind: 'legacy'}};
    // With a known 2026 server no request was made yet, so nothing is proved.
    if (prior?.kind !== 'modern') this.lastError = null;
    return client;
  }

  /** The tools of the server, from all pages. */
  async listTools(client, options) {
    if (!client.getServerCapabilities()?.tools) return [];
    const all = [];
    let cursor;
    for (let i = 0; i < MAX_PAGES; i++) {
      const page = await client.request({method: 'tools/list', params: cursor ? {cursor} : {}}, options);
      all.push(...page.tools);
      if (!(cursor = page.nextCursor)) break;
    }
    return all;
  }

  /** Closes a connection, ending its session on the server. */
  async close(client) {
    const {transport} = client;
    await Promise.race([Promise.resolve(transport?.terminateSession?.()).catch(() => {}), new Promise(r => setTimeout(r, 2000).unref())]);
    await client.close().catch(() => {});
  }

  /** Remembers an error for mcp.status and returns it. */
  fail(error) {
    this.lastError = {code: error.code, message: this.redact(error.message), at: new Date().toISOString()};
    return error;
  }
}
