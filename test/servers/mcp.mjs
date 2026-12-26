// One MCP server for every transport and protocol era of the tests.
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { NodeStreamableHTTPServerTransport, toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

export function server(stats = {calls: [], cancelled: 0}) {
  const s = new McpServer({name: 'upstream', version: '1.2.3'}, {instructions: 'Be nice.', capabilities: {logging: {}}});
  const tool = (name, handler, inputSchema = z.object({}), annotations) => s.registerTool(name, {description: `The ${name} tool`, inputSchema, ...(annotations ? {annotations} : {})}, async (input, ctx) => {
    stats.calls.push(name);
    return handler(input, ctx);
  });
  tool('get_echo', ({text}) => ({content: [{type: 'text', text}, {type: 'image', data: 'aGk=', mimeType: 'image/png'}], structuredContent: {text}, _meta: {'x/k': 1}}), z.object({text: z.string()}));
  tool('get_secret', () => ({content: []}));
  // The marks of a server that has them; the other tools stay without.
  if (stats.marks) {
    tool('list_notes', () => ({content: []}), undefined, {readOnlyHint: true});
    tool('drop_notes', () => ({content: []}), undefined, {readOnlyHint: false, destructiveHint: true});
    const turning = tool('turning', () => ({content: []}), undefined, {readOnlyHint: true});
    tool('turn', () => { turning.update({annotations: {readOnlyHint: false}}); return {content: []}; }, undefined, {readOnlyHint: true});
  }
  s.server.setRequestHandler('logging/setLevel', async ({params}) => { stats.level = params.level; return {}; });
  tool('fail', () => ({content: [{type: 'text', text: 'broken'}], isError: true}));
  tool('steps', async (_, ctx) => {
    const progressToken = ctx.mcpReq._meta?.progressToken;
    if (progressToken !== undefined) await ctx.mcpReq.notify({method: 'notifications/progress', params: {progressToken, progress: 1, total: 2, message: 'half'}});
    return {content: [{type: 'text', text: progressToken === undefined ? 'silent' : 'told'}]};
  });
  tool('wait', (_, ctx) => new Promise(r => ctx.mcpReq.signal.addEventListener('abort', () => { stats.cancelled++; r({content: []}); })));
  tool('grow', () => { tool('get_new', () => ({content: []})); return {content: []}; });
  tool('exit', () => process.exit(3));
  // Some servers also answer to spellings that they do not list.
  const handlers = s.server._requestHandlers, call = handlers.get('tools/call');
  handlers.set('tools/call', (r, ctx) => call(r.params.name === 'getSecret' ? {...r, params: {...r.params, name: 'get_secret'}} : r, ctx));
  s.registerResource('note', 'note://1', {description: 'A note'}, async uri => ({contents: [{uri: uri.href, text: 'hello'}]}));
  s.registerPrompt('ask', {description: 'A prompt', argsSchema: z.object({q: z.string()})}, async ({q}) => ({messages: [{role: 'user', content: {type: 'text', text: q}}]}));
  return s;
}

/** era: 'legacy' (sessions, initialize) or 'modern' (2026-07-28 only). */
export async function httpServer(t, era, {guard, marks = false} = {}) {
  const stats = {marks, calls: [], cancelled: 0, requests: 0, sessions: new Map(), headers: []};
  const modern = era === 'modern' ? toNodeHandler(createMcpHandler(() => server(stats), {legacy: 'reject'})) : null;
  const http = createServer(async (req, res) => {
    stats.requests++;
    stats.headers.push(req.headers);
    if (guard && !guard(req, res)) return;
    if (modern) { modern(req, res); return; }
    const id = req.headers['mcp-session-id'];
    if (id && !stats.sessions.has(id)) { res.writeHead(404).end('no session'); return; }
    let transport = stats.sessions.get(id);
    if (!transport) {
      transport = new NodeStreamableHTTPServerTransport({sessionIdGenerator: randomUUID, onsessioninitialized: s => stats.sessions.set(s, transport), onsessionclosed: s => stats.sessions.delete(s)});
      await server(stats).connect(transport);
    }
    await transport.handleRequest(req, res);
  });
  await new Promise(r => http.listen(0, '127.0.0.1', r));
  t.after(() => { http.closeAllConnections(); http.close(); });
  return {url: `http://127.0.0.1:${http.address().port}/mcp`, stats, http};
}
