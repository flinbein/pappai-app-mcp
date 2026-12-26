// One mcp.use: an MCP server for the agent on one side, the client of the configured server on the other. The two may
// speak different revisions of the protocol, so messages are answered on each side rather than copied.
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { ProtocolError, ProtocolErrorCode, SdkHttpError, UnauthorizedError } from '@modelcontextprotocol/client';
import { Server } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';

// The agent decides when it has waited enough; this only bounds a forgotten request.
export const REQUEST_MS = 3_600_000;
const REQUESTS = {
  tools: ['tools/list', 'tools/call'],
  resources: ['resources/list', 'resources/templates/list', 'resources/read', 'resources/subscribe', 'resources/unsubscribe'],
  prompts: ['prompts/list', 'prompts/get'],
  completions: ['completion/complete'],
  logging: ['logging/setLevel'],
};
const NOTIFICATIONS = new Set(['notifications/message', 'notifications/resources/updated', 'notifications/resources/list_changed',
  'notifications/tools/list_changed', 'notifications/prompts/list_changed']);
// Results pass as the server gave them.
const anything = {'~standard': {version: 1, vendor: 'pappai', validate: value => ({value})}};

/** Resolves when the agent closes stdin; throws mcp_unavailable when the server goes away, or the reason of the signal. */
export async function serve({client, upstream, filter, stdin, stdout, signal}) {
  const modern = client.getProtocolEra() === 'modern';
  const offered = client.getServerCapabilities() ?? {};
  const capabilities = Object.fromEntries(Object.keys(REQUESTS).filter(k => offered[k] && !(modern && k === 'logging')).map(k => [k, {...offered[k]}]));
  // Subscriptions of the 2026 revision work through a request of their own, which this gateway does not open.
  if (modern && capabilities.resources) delete capabilities.resources.subscribe;
  const methods = new Set(Object.keys(capabilities).flatMap(k => REQUESTS[k]));
  const server = new Server(client.getServerVersion() ?? {name: 'mcp', version: '0'}, {capabilities, instructions: client.getInstructions()});
  // The library would answer this one itself.
  server.removeRequestHandler('logging/setLevel');

  let finish;
  const ended = new Promise((resolve, reject) => { finish = error => { if (error) reject(error); else resolve(); }; });
  const gone = message => finish(upstream.fail(new MethodError('mcp_unavailable', message)));

  // A server may answer to spellings that it does not list (listTeams, list_teams), and the rules only know the listed
  // ones. So under rules only a listed name passes; an unknown one may have appeared since, hence the second look.
  let listed = new Map();
  const available = async (name, options) => {
    if (!filter.limited) return true;
    if (!listed.has(name)) listed = new Map((await upstream.listTools(client, options)).map(t => [t.name, t]));
    return listed.has(name) && filter(listed.get(name));
  };

  const forward = async ({method, params}, ctx) => {
    if (!methods.has(method)) throw new ProtocolError(ProtocolErrorCode.MethodNotFound, 'Method not found');
    const {progressToken, ...meta} = ctx.mcpReq._meta ?? params?._meta ?? {};
    const {_meta, ...rest} = params ?? {};
    const input = {...rest, ...(Object.keys(meta).length ? {_meta: meta} : {})};
    const options = {signal: ctx.mcpReq.signal, timeout: REQUEST_MS,
      ...(progressToken !== undefined ? {onprogress: p => { void ctx.mcpReq.notify({method: 'notifications/progress', params: {...p, progressToken}}).catch(() => {}); }} : {})};
    try {
      if (method === 'tools/call' && !await available(params?.name, {signal: options.signal, timeout: REQUEST_MS})) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Tool ${params?.name} is not available`);
      // The 2026 revision wants headers made from the tool's schema, which callTool adds.
      const result = modern && method === 'tools/call' ? await client.callTool(input, options) : await client.request({method, params: input}, anything, options);
      upstream.lastError = null;
      return method === 'tools/list' ? {...result, tools: result.tools.filter(filter)} : result;
    } catch (e) {
      if (ctx.mcpReq.signal.aborted) throw e;
      if (e instanceof ProtocolError) throw new ProtocolError(e.code, upstream.redact(e.message), e.data === undefined ? undefined : upstream.redact.value(e.data));
      const message = upstream.redact(`The MCP server did not answer: ${e.message}`);
      // The server forgot the session: only a new connection helps, after this answer.
      if (e instanceof SdkHttpError && e.status === 404) setTimeout(gone, 50, message);
      else upstream.fail(new MethodError(e instanceof UnauthorizedError ? 'auth_missing' : 'mcp_unavailable', message));
      throw new ProtocolError(ProtocolErrorCode.InternalError, message);
    }
  };
  server.fallbackRequestHandler = forward;

  client.fallbackNotificationHandler = async ({method, params}) => {
    // The marks of the tools may have changed with the list.
    if (method === 'notifications/tools/list_changed') listed = new Map();
    if (NOTIFICATIONS.has(method)) await server.notification({method, params}).catch(() => {});
  };
  client.onclose = () => gone('The MCP server closed the connection');
  const aborted = () => finish(signal.reason);
  signal.addEventListener('abort', aborted, {once: true});
  if (signal.aborted) aborted();
  for (const event of ['end', 'close', 'error']) stdin.once(event, () => finish());
  stdout.once('error', () => finish());

  try {
    await server.connect(new StdioServerTransport(stdin, stdout));
    await ended;
  } finally {
    signal.removeEventListener('abort', aborted);
    client.onclose = undefined;
    await Promise.all([server.close().catch(() => {}), upstream.close(client)]);
    if (!stdout.destroyed) await new Promise(r => { stdout.end(r); setTimeout(r, 1000).unref(); });
  }
}
