import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { createMethods } from '../src/methods.mjs';
import { Store } from '../src/store.mjs';
import { httpServer } from './servers/mcp.mjs';
import { oauthServer } from './servers/oauth.mjs';

const settle = (ms = 50) => new Promise(r => setTimeout(r, ms));
async function world({appUrl, online = true} = {}) {
  const store = Store.fromStdin('', async () => {}), events = [];
  const runtime = {publish: async (name, data) => { events.push([name, data]); }, me: async () => ({id: 'SELF'}),
    call: async (node, method) => { assert.deepEqual([node, method], ['SELF', '$.app.http.get']); if (appUrl instanceof Error) throw appUrl; return {url: appUrl ?? null}; }};
  const {methods, oauth} = createMethods({store, runtime, online: () => online});
  const ctx = {signal: new AbortController().signal};
  const run = (name, input = {}, extra = {}) => methods[name](input, {...ctx, ...extra});
  return {store, events, run, oauth};
}
const use = (w, input = {}) => {
  const stdin = new PassThrough(), stdout = new PassThrough(), abort = new AbortController();
  return {stdin, stdout, abort, done: w.run('mcp.use', input, {signal: abort.signal, stdin: async () => stdin, stdout: async () => stdout}).then(r => r ?? 'ended', e => e)};
};

test('an APP that is not configured says so', async () => {
  const w = await world();
  assert.deepEqual(await w.run('mcp.status'), {configured: false, auth: 'missing', uses: 0, hint: 'Set the connection up with mcp.setup in a terminal, or with mcp.config.set'});
  assert.deepEqual(await w.run('mcp.config.get'), {config: null, version: 0, secrets: []});
  const t = await w.run('mcp.test');
  assert.equal(t.ok, false);
  assert.equal(t.error.code, 'not_configured');
  await assert.rejects(w.run('mcp.tools'), {code: 'not_configured'});
  assert.equal((await use(w).done).code, 'not_configured');
});

test('the configuration shows which secrets are set, never their values', async () => {
  const w = await world();
  const config = {transport: 'http', url: 'https://x.example/mcp', auth: {type: 'bearer', secret: 'T'}};
  const set = await w.run('mcp.config.set', {config});
  assert.deepEqual(set, {version: 1, missingSecrets: ['T']});
  assert.equal((await w.run('mcp.status')).hint, 'Secrets that are not set: T');
  await w.run('mcp.config.set', {config, secrets: {T: 'val-ue'}});
  const got = await w.run('mcp.config.get');
  assert.deepEqual(got, {config, version: 2, secrets: [{name: 'T', set: true}]});
  assert.equal((await w.run('mcp.status')).auth, 'ok');
  assert.ok(!JSON.stringify([got, w.events]).includes('val-ue'));
  assert.deepEqual(w.events.map(e => e[0]), ['mcp.status.changed', 'mcp.status.changed']);
  assert.deepEqual(w.events[1][1], {auth: 'ok'});
});

test('test, tools and status follow the server', async t => {
  const s = await httpServer(t, 'modern');
  const w = await world();
  await w.run('mcp.config.set', {config: {transport: 'http', url: s.url, tools: {allow: ['get_*']}}});
  const r = await w.run('mcp.test');
  assert.deepEqual({ok: r.ok, tools: r.tools, protocol: r.protocol, name: r.serverInfo.name}, {ok: true, tools: 2, protocol: 'modern', name: 'upstream'});
  assert.ok(r.ms >= 0);
  assert.deepEqual((await w.run('mcp.tools')).tools, [{name: 'get_echo', description: 'The get_echo tool'}, {name: 'get_secret', description: 'The get_secret tool'}]);
  const all = (await w.run('mcp.tools', {all: true})).tools;
  assert.deepEqual(all.filter(x => /^(get_echo|fail)$/.test(x.name)), [{name: 'get_echo', description: 'The get_echo tool', allowed: true}, {name: 'fail', description: 'The fail tool', allowed: false}]);
  s.http.closeAllConnections(); s.http.close();
  await settle();
  const bad = await w.run('mcp.test');
  assert.equal(bad.error.code, 'mcp_unavailable');
  const status = await w.run('mcp.status');
  assert.equal(status.auth, 'error');
  assert.equal(status.lastError.code, 'mcp_unavailable');
});

test('without a network an http connection hints at the permit', async () => {
  const w = await world({online: false});
  await w.run('mcp.config.set', {config: {transport: 'http', url: 'https://x.example/mcp'}});
  const hint = 'The APP has no network: give it the permission {"network": true} and restart it';
  assert.equal((await w.run('mcp.status')).hint, hint);
  // Not "fetch failed": everything that needs the server says what is missing. Nothing listens on port 1.
  await w.run('mcp.config.set', {config: {transport: 'http', url: 'http://127.0.0.1:1/mcp', auth: {type: 'oauth', redirect: 'paste'}}});
  for (const name of ['mcp.test', 'mcp.tools', 'mcp.authorize.start']) {
    const {error} = await w.run(name).catch(e => ({error: e}));
    assert.deepEqual([name, error.code, error.message], [name, 'mcp_unavailable', hint]);
  }
});

test('uses are counted, and a new configuration ends them', async t => {
  const s = await httpServer(t, 'legacy');
  const w = await world();
  const config = {transport: 'http', url: s.url};
  await w.run('mcp.config.set', {config});
  const a = use(w), b = use(w, {tools: {deny: ['x']}});
  await settle(200);
  assert.equal((await w.run('mcp.status')).uses, 2);
  a.stdin.end();
  assert.deepEqual(await a.done, 'ended');
  await w.run('mcp.config.set', {config: {...config, description: 'new'}});
  assert.equal((await b.done).code, 'config_changed');
  assert.equal((await w.run('mcp.status')).uses, 0);
  assert.equal((await use(w, {tools: {allow: 'x'}}).done).code, 'invalid_config');
});

test('signing in without a terminal', async t => {
  const s = await oauthServer(t);
  const w = await world({appUrl: 'https://app.example/'});
  await assert.rejects(w.run('mcp.authorize.start'), {code: 'not_configured'});
  const config = {transport: 'http', url: s.url, auth: {type: 'oauth'}};
  await w.run('mcp.config.set', {config});
  const paste = await w.run('mcp.authorize.start');
  assert.equal(paste.redirect, 'paste');
  assert.equal(new URL(paste.url).searchParams.get('redirect_uri'), 'http://localhost:33418/callback');
  assert.deepEqual(await w.run('mcp.authorize.finish', {url: s.agree(paste.url)}), {auth: 'ok'});
  assert.ok((await w.run('mcp.status')).signedInAt);
  assert.deepEqual(w.events.at(-1), ['mcp.status.changed', {auth: 'ok'}]);
  await w.run('mcp.config.set', {config: {...config, auth: {type: 'oauth', redirect: 'app'}}});
  assert.equal((await w.run('mcp.status')).auth, 'missing');
  assert.equal(new URL((await w.run('mcp.authorize.start')).url).searchParams.get('redirect_uri'), 'https://app.example/oauth/callback');
  await w.run('mcp.config.set', {config: {...config, auth: {type: 'oauth', redirect: 'app', redirectUri: 'https://proxy.example/cb'}}});
  assert.equal(new URL((await w.run('mcp.authorize.start')).url).searchParams.get('redirect_uri'), 'https://proxy.example/cb');
  assert.deepEqual(await w.run('mcp.logout'), {revoked: false});
});

test('signing in that does not apply is explained', async () => {
  const w = await world({appUrl: null});
  await w.run('mcp.config.set', {config: {transport: 'stdio', command: 'x', auth: {type: 'command', login: {command: 'y'}}}});
  await assert.rejects(w.run('mcp.authorize.start'), {code: 'terminal_required'});
  await w.run('mcp.config.set', {config: {transport: 'stdio', command: 'x'}});
  await assert.rejects(w.run('mcp.authorize.start'), {code: 'not_applicable'});
  const app = {transport: 'http', url: 'http://localhost:1/mcp', auth: {type: 'oauth', redirect: 'app'}};
  await w.run('mcp.config.set', {config: app});
  await assert.rejects(w.run('mcp.authorize.start'), {code: 'no_public_address', message: /http.*permission.*redirectUri/});
  const denied = await world({appUrl: Object.assign(new Error('no'), {code: 'pappai.permission_denied'})});
  await denied.run('mcp.config.set', {config: app});
  await assert.rejects(denied.run('mcp.authorize.start'), {code: 'no_public_address'});
  assert.ok(MethodError);
});
