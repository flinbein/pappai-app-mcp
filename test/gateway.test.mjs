import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readLines } from '@flinbein/pappai-agent-kit/lines';
import { toolFilter } from '../src/filter.mjs';
import { serve } from '../src/gateway.mjs';
import { Store } from '../src/store.mjs';
import { Upstream } from '../src/upstream.mjs';
import { httpServer } from './servers/mcp.mjs';

const settle = (ms = 50) => new Promise(r => setTimeout(r, ms));
const script = fileURLToPath(new URL('servers/stdio.mjs', import.meta.url));

export async function storeWith(config, secrets) {
  const store = Store.fromStdin('', async () => {});
  await store.setConfig({config, secrets});
  return store;
}

async function agent(t, config, {rules = [], secrets, upstream, store} = {}) {
  store ??= await storeWith(config, secrets);
  upstream ??= new Upstream(store);
  const abort = new AbortController();
  const client = await upstream.connect({signal: abort.signal});
  const stdin = new PassThrough(), stdout = new PassThrough(), out = [];
  readLines(stdout, l => out.push(JSON.parse(l)));
  const done = serve({client, upstream, filter: toolFilter(...rules), stdin, stdout, signal: abort.signal}).then(() => 'ended', e => e);
  t.after(() => abort.abort());
  let n = 0;
  const send = m => stdin.write(JSON.stringify({jsonrpc: '2.0', ...m}) + '\n');
  const request = async (method, params, id = ++n) => {
    send({id, method, ...(params ? {params} : {})});
    for (let i = 0; i < 500; i++) { const m = out.find(x => x.id === id); if (m) return m; await settle(10); }
    throw new Error(`no answer to ${method}`);
  };
  const init = await request('initialize', {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'codex', version: '1'}});
  send({method: 'notifications/initialized'});
  return {store, upstream, client, out, send, request, init: init.result, stdin, stdout, done, abort};
}

const kinds = {
  legacy: async t => { const s = await httpServer(t, 'legacy'); return {config: {transport: 'http', url: s.url}, calls: () => s.stats.calls, stats: s.stats}; },
  modern: async t => { const s = await httpServer(t, 'modern'); return {config: {transport: 'http', url: s.url}, calls: () => s.stats.calls, stats: s.stats}; },
  stdio: async () => ({config: {transport: 'stdio', command: process.execPath, args: [script]}, calls: () => null}),
};

for (const [kind, make] of Object.entries(kinds)) {
  test(`${kind}: an agent of 2025-06-18 gets the server's own answers`, async t => {
    const s = await make(t);
    const a = await agent(t, s.config, {rules: [{deny: ['get_secret']}]});
    assert.equal(a.init.protocolVersion, '2025-06-18');
    assert.equal(a.init.instructions, 'Be nice.');
    assert.deepEqual({name: a.init.serverInfo.name, version: a.init.serverInfo.version}, {name: 'upstream', version: '1.2.3'});
    assert.ok(a.init.capabilities.tools && a.init.capabilities.resources && a.init.capabilities.prompts);
    const {tools} = (await a.request('tools/list')).result;
    assert.deepEqual(tools.map(x => x.name), ['get_echo', 'fail', 'steps', 'wait', 'grow', 'exit']);
    assert.equal(tools[0].inputSchema.properties.text.type, 'string');
    const {result} = await a.request('tools/call', {name: 'get_echo', arguments: {text: 'a\u2028b'}});
    assert.deepEqual(result.content, [{type: 'text', text: 'a\u2028b'}, {type: 'image', data: 'aGk=', mimeType: 'image/png'}]);
    assert.deepEqual(result.structuredContent, {text: 'a\u2028b'});
    assert.equal(result._meta['x/k'], 1);
    assert.equal((await a.request('tools/call', {name: 'fail'})).result.isError, true);
    assert.equal((await a.request('resources/read', {uri: 'note://1'})).result.contents[0].text, 'hello');
    assert.equal((await a.request('prompts/get', {name: 'ask', arguments: {q: 'why'}})).result.messages[0].content.text, 'why');
    assert.deepEqual((await a.request('ping')).result, {});
    assert.equal((await a.request('tasks/list')).error.code, -32601);
  });

  test(`${kind}: a hidden tool cannot be called`, async t => {
    const s = await make(t);
    const a = await agent(t, s.config, {rules: [{allow: ['get_*']}, {deny: ['get_secret']}]});
    const {error} = await a.request('tools/call', {name: 'get_secret', arguments: {}});
    assert.equal(error.code, -32602);
    assert.match(error.message, /get_secret is not available/);
    if (s.calls()) assert.deepEqual(s.calls(), []);
  });

  test(`${kind}: progress keeps the agent's token, and a cancelled call ends on the server`, async t => {
    const s = await make(t);
    const a = await agent(t, s.config);
    assert.equal((await a.request('tools/call', {name: 'steps', _meta: {progressToken: 'mine'}})).result.content[0].text, 'told');
    assert.deepEqual(a.out.find(m => m.method === 'notifications/progress').params, {progressToken: 'mine', progress: 1, total: 2, message: 'half'});
    a.send({id: 'w', method: 'tools/call', params: {name: 'wait'}});
    await settle(150);
    a.send({method: 'notifications/cancelled', params: {requestId: 'w', reason: 'enough'}});
    await settle(150);
    if (s.stats) assert.equal(s.stats.cancelled, 1);
    assert.ok(!a.out.some(m => m.id === 'w'));
    assert.ok((await a.request('tools/list')).result);
  });
}

test('a call has an hour, not the minute of the SDK', async t => {
  const s = await kinds.legacy(t);
  const a = await agent(t, s.config);
  const seen = [];
  const request = a.client.request.bind(a.client);
  a.client.request = (r, schema, options) => { seen.push([r.method, options.timeout]); return request(r, schema, options); };
  await a.request('tools/call', {name: 'get_echo', arguments: {text: 'x'}});
  assert.deepEqual(seen, [['tools/call', 3_600_000]]);
});

test('a changed list reaches the agent', async t => {
  const a = await agent(t, (await kinds.stdio()).config);
  await a.request('tools/call', {name: 'grow'});
  await settle(200);
  assert.ok(a.out.some(m => m.method === 'notifications/tools/list_changed'));
  assert.ok((await a.request('tools/list')).result.tools.some(x => x.name === 'get_new'));
});

test('closing stdin ends the use, the child process and the session', async t => {
  const file = join(mkdtempSync(join(tmpdir(), 'mcp-pid-')), 'pid');
  const {config} = await kinds.stdio();
  const a = await agent(t, {...config, env: {PID_FILE: file}});
  const pid = Number(readFileSync(file, 'utf8'));
  process.kill(pid, 0);
  a.stdin.end();
  assert.equal(await a.done, 'ended');
  await settle(300);
  assert.throws(() => process.kill(pid, 0));
  const s = await kinds.legacy(t);
  const b = await agent(t, s.config);
  assert.equal(s.stats.sessions.size, 1);
  b.stdin.end();
  assert.equal(await b.done, 'ended');
  assert.equal(s.stats.sessions.size, 0);
});

test('a server that exits or forgets the session ends the use', async t => {
  const a = await agent(t, (await kinds.stdio()).config);
  a.send({id: 'x', method: 'tools/call', params: {name: 'exit'}});
  assert.equal((await a.done).code, 'mcp_unavailable');
  const s = await kinds.legacy(t);
  const b = await agent(t, s.config);
  s.stats.sessions.clear();
  assert.ok((await b.request('tools/list')).error);
  assert.equal((await b.done).code, 'mcp_unavailable');
});

test('an aborted signal ends the use with its reason', async t => {
  const a = await agent(t, (await kinds.stdio()).config);
  const reason = Object.assign(new Error('changed'), {code: 'config_changed'});
  a.abort.abort(reason);
  assert.equal(await a.done, reason);
});

test('secrets reach the server and nothing else', async t => {
  const s = await httpServer(t, 'legacy', {guard: (req, res) => {
    if (req.headers.authorization === 'Bearer s3cret-token') return true;
    res.writeHead(500).end(`bad header ${req.headers.authorization}`);
    return false;
  }});
  const http = {transport: 'http', url: s.url};
  await agent(t, {...http, auth: {type: 'bearer', secret: 'T'}}, {secrets: {T: 's3cret-token'}});
  const wrong = new Upstream(await storeWith({...http, auth: {type: 'headers', headers: {Authorization: {secret: 'T'}}}}, {T: 'wrong-value'}));
  await assert.rejects(wrong.connect({}), e => { assert.equal(e.code, 'mcp_unavailable'); assert.ok(!e.message.includes('wrong-value'), e.message); return true; });
  assert.ok(!JSON.stringify(wrong.lastError).includes('wrong-value'));
  const broken = new Upstream(await storeWith({transport: 'stdio', command: process.execPath, args: [script, 'broken'], env: {TOKEN: {secret: 'T'}}}, {T: 'child-value'}));
  await assert.rejects(broken.connect({}), e => { assert.match(e.message, /starting with \*\*\*/); return true; });
});

test('what is not set up is told apart', async () => {
  await assert.rejects(new Upstream(Store.fromStdin('', async () => {})).connect({}), {code: 'not_configured'});
  await assert.rejects(new Upstream(await storeWith({transport: 'http', url: 'https://x.example', auth: {type: 'bearer', secret: 'T'}})).connect({}), {code: 'auth_missing', message: /T/});
  await assert.rejects(new Upstream(await storeWith({transport: 'stdio', command: '/no/such/program'})).connect({}), {code: 'mcp_unavailable'});
  assert.ok(!existsSync('/no/such/program'));
});

test('the era of the server is asked once', async t => {
  const s = await kinds.legacy(t);
  const first = await agent(t, s.config);
  const before = s.stats.requests;
  await agent(t, null, {store: first.store, upstream: first.upstream});
  const again = s.stats.headers.slice(before);
  assert.ok(!again.some(h => h['mcp-method'] === 'server/discover'), 'no second probe');
});

test('a server that is silent before initialize connects within the patience of an agent', async t => {
  const since = Date.now();
  const a = await agent(t, {transport: 'stdio', command: process.execPath, args: [script, 'silent']});
  assert.ok(Date.now() - since < 6000, String(Date.now() - since));
  assert.ok((await a.request('tools/list')).result);
});

test('cancelling while it connects returns at once', async () => {
  const upstream = new Upstream(await storeWith({transport: 'stdio', command: process.execPath, args: [script, 'silent']}));
  const abort = new AbortController(), reason = new Error('enough');
  setTimeout(() => abort.abort(reason), 200);
  const since = Date.now();
  await assert.rejects(upstream.connect({signal: abort.signal}), reason);
  assert.ok(Date.now() - since < 1000, String(Date.now() - since));
  assert.equal(upstream.lastError, null);
});

test('the log level reaches the server', async t => {
  const s = await kinds.legacy(t);
  const a = await agent(t, s.config);
  assert.deepEqual((await a.request('logging/setLevel', {level: 'debug'})).result, {});
  assert.equal(s.stats.level, 'debug');
});

for (const era of ['legacy', 'modern']) test(`${era}: one failure is forgotten after the next answer, and only then`, async t => {
  let broken = false;
  const s = await httpServer(t, era, {guard: (_, res) => { if (broken) res.writeHead(500).end('oops'); return !broken; }});
  const a = await agent(t, {transport: 'http', url: s.url});
  broken = true;
  assert.ok((await a.request('tools/list')).error);
  assert.equal(a.upstream.lastError.code, 'mcp_unavailable');
  // The cached era lets a client of the 2026 revision "connect" without a request.
  await a.upstream.connect({}).then(c => c.close(), () => {});
  assert.ok(a.upstream.lastError);
  broken = false;
  assert.ok((await a.request('tools/list')).result);
  assert.equal(a.upstream.lastError, null);
});

for (const [kind, make] of Object.entries(kinds)) test(`${kind}: another spelling of a denied tool is refused`, async t => {
  const {config} = await make(t);
  const open = await agent(t, config);
  assert.ok((await open.request('tools/call', {name: 'getSecret'})).result, 'without rules the server decides');
  for (const rule of [{deny: ['get_secret']}, {allow: ['get*'], deny: ['get_secret']}, {allow: ['getS*']}]) {
    const a = await agent(t, config, {rules: [rule]});
    assert.match((await a.request('tools/call', {name: 'getSecret'})).error?.message ?? 'passed', /not available/);
  }
  const a = await agent(t, config, {rules: [{deny: ['get_secret']}]});
  assert.ok((await a.request('tools/call', {name: 'get_echo', arguments: {text: 'x'}})).result);
  if (kind === 'modern') return;
  // A tool that appears later is found.
  await a.request('tools/call', {name: 'grow'});
  assert.ok((await a.request('tools/call', {name: 'get_new'})).result);
});

for (const era of ['legacy', 'modern']) test(`${era}: read-only tools are told by the marks of the server`, async t => {
  const s = await httpServer(t, era, {marks: true}), config = {transport: 'http', url: s.url};
  const a = await agent(t, config, {rules: [{readOnly: true}]});
  assert.deepEqual((await a.request('tools/list')).result.tools.map(x => x.name), ['list_notes', 'turning', 'turn']);
  assert.ok((await a.request('tools/call', {name: 'list_notes'})).result);
  for (const name of ['drop_notes', 'get_echo', 'missing']) assert.match((await a.request('tools/call', {name})).error?.message ?? 'passed', /not available/);
  assert.deepEqual(s.stats.calls, ['list_notes']);
  // The profile narrows the rules of the connection.
  const b = await agent(t, config, {rules: [{readOnly: true}, {allow: ['drop_notes', 'turn*']}]});
  assert.deepEqual((await b.request('tools/list')).result.tools.map(x => x.name), ['turning', 'turn']);
});

test('a tool that loses its read-only mark is refused from then on', async t => {
  const s = await httpServer(t, 'legacy', {marks: true}), a = await agent(t, {transport: 'http', url: s.url}, {rules: [{readOnly: true}]});
  assert.ok((await a.request('tools/call', {name: 'turning'})).result);
  await a.request('tools/call', {name: 'turn'});
  for (let i = 0; i < 50 && !a.out.some(m => m.method === 'notifications/tools/list_changed'); i++) await new Promise(r => setTimeout(r, 20));
  assert.match((await a.request('tools/call', {name: 'turning'})).error?.message ?? 'passed', /not available/);
});
