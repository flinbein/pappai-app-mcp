// The methods that stand for what a server offers, with real servers and a pappai that remembers the features.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { text } from 'node:stream/consumers';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { catalog } from '../src/catalog.mjs';
import { createMethods } from '../src/methods.mjs';
import { manifest } from '../src/manifest.mjs';
import { Store } from '../src/store.mjs';
import { httpServer } from './servers/mcp.mjs';

const settle = (ms = 50) => new Promise(r => setTimeout(r, ms));
const until = async fn => { for (let i = 0; i < 400; i++) { if (await fn()) return; await settle(10); } assert.fail(`never: ${fn}`); };

async function world(t, config, {dir, waitMs, now} = {}) {
  if (!dir) { dir = mkdtempSync(join(tmpdir(), 'mcp-tools-')); t.after(() => rmSync(dir, {recursive: true, force: true})); }
  const shown = {...manifest('', '').features}, updates = [], logs = [], disk = new Map(), folders = new Set(['/work']);
  const runtime = {
    publish: async () => {}, me: async () => ({id: 'SELF'}), help: async () => structuredClone(shown),
    update: async ({features}) => { updates.push(features); for (const [k, v] of Object.entries(features)) if (v === null) delete shown[k]; else shown[k] = v; },
  };
  const openLease = async () => ({
    close() {},
    async checkFolder(path) { if (!path.startsWith('/work')) throw new MethodError('permission_denied', 'no'); },
    async mkdir(path) { folders.add(path); },
    async create(path, data) { assert.ok(folders.has(path.replace(/\/[^/]*$/, '')), path); if (disk.has(path)) throw new MethodError('file_exists', path); disk.set(path, data); },
  });
  const store = Store.fromStdin('', async () => {});
  const app = createMethods({store, runtime, online: () => true, dir, server: {openLease, waitMs, now, log: m => logs.push(m)}});
  t.after(() => app.server.close(new Error('end')));
  if (config) await app.methods['mcp.config.set']({config});
  const call = (method, input = {}, {signal = new AbortController().signal, lease = 'L1', from = 'U', tag = null, lent = null, stream = false} = {}) => {
    const out = new PassThrough(), got = text(out);
    const ctx = {signal, call: {method, from, lease, tag, lent, streams: stream ? {stdout: true} : {}}, stdout: async () => out};
    const fn = app.methods[method] ?? app.find(method);
    assert.ok(fn, method);
    return stream ? fn(input, ctx).then(async result => ({result, stdout: await got})) : fn(input, ctx);
  };
  const ready = () => until(() => Object.keys(shown).some(k => /^(tools|resources|prompts)$/.test(k)));
  if (config && config.expose !== 'use') await ready();
  return {app, store, shown, updates, logs, disk, call, dir};
}
const http = (s, more = {}) => ({transport: 'http', url: s.url, ...more});
const errorOf = promise => promise.then(r => assert.fail(`no error: ${JSON.stringify(r)}`), e => e);

for (const era of ['modern', 'legacy']) {
  test(`${era}: tools, resources and prompts are methods`, async t => {
    const s = await httpServer(t, era, {extra: true}), w = await world(t, http(s));
    assert.equal(w.shown['tools.picture'].readOnly, true);
    assert.equal(w.shown['tools.count'].readOnly, undefined);
    assert.equal(w.shown['tools.get_echo'].hints['input.arguments'].content.properties.text.type, 'string');
    assert.match(w.shown.tools.doc, /Be nice\./);
    assert.deepEqual(await w.call('tools.get_echo', {arguments: {text: 'hi'}}).then(r => [r.content[0], r.structured]), [{type: 'text', text: 'hi'}, {text: 'hi'}]);
    assert.deepEqual((await w.call('resources.list')).resources.map(r => r.uri), ['note://1']);
    assert.deepEqual(await w.call('resources.read', {uri: 'note://1'}).then(r => r.contents[0].text), 'hello');
    assert.deepEqual((await w.call('prompts.list')).prompts.map(p => p.name), ['ask']);
    assert.deepEqual(await w.call('prompts.get', {name: 'ask', arguments: {q: 'why'}}).then(r => r.messages[0].content.text), 'why');
    const failed = await errorOf(w.call('tools.fail'));
    assert.deepEqual([failed.code, failed.message, failed.data], ['tool_failed', 'broken', {content: [{type: 'text', text: 'broken'}]}]);
    const wrong = await errorOf(w.call('tools.get_echo', {arguments: {}}));
    assert.ok(['mcp_error', 'tool_failed'].includes(wrong.code), wrong.code);
    assert.equal((await errorOf(w.call('tools.nothing'))).code, 'not_available');
    assert.equal(w.app.find('other.nothing'), undefined);
  });

  test(`${era}: files of an answer`, async t => {
    const s = await httpServer(t, era, {extra: true}), w = await world(t, http(s));
    const kept = await w.call('tools.picture');
    assert.deepEqual(kept.content.map(b => b.type), ['text', 'image', 'resource_link']);
    const {file, size, data} = kept.content[1];
    assert.deepEqual([size, data], [8, undefined]);
    assert.equal((await errorOf(w.call('mcp.file.get', {file}))).code, 'invalid_input');
    assert.equal((await errorOf(w.call('mcp.file.get', {file, out: '/work'}, {lease: 'L2', lent: 'X'}))).code, 'not_found');
    // Another session of the same lease may take it.
    const got = await w.call('mcp.file.get', {file, out: '/work/new'}, {lent: 'X', tag: {a: 'b'}});
    assert.equal(w.disk.get(got.path).length, 8);
    assert.equal((await w.call('mcp.file.get', {file}, {stream: true})).result.size, 8);

    const calls = s.stats.calls.length;
    assert.equal((await errorOf(w.call('tools.picture', {out: '/work'}))).code, 'permission_denied');
    assert.equal((await errorOf(w.call('tools.picture', {out: '/etc'}, {lent: 'X'}))).code, 'permission_denied');
    assert.equal((await errorOf(w.call('tools.picture', {out: '/work/../etc'}, {lent: 'X'}))).code, 'permission_denied');
    assert.equal(s.stats.calls.length, calls);
    const {path} = (await w.call('tools.picture', {out: '/work/shots/'}, {lent: 'X'})).content[1];
    assert.match(path, /^\/work\/shots\/picture-[0-9a-f]{6}-1\.png$/);
    assert.equal(w.disk.get(path).length, 8);
    const long = await w.call('tools.text', {arguments: {size: 100_000}});
    assert.deepEqual([long.content[0].size, long.content[0].preview.length], [100_000, 500]);
  });

  test(`${era}: the server asks, and the next call answers`, async t => {
    const s = await httpServer(t, era, {extra: true}), w = await world(t, http(s, {questions: {forms: true}}), {waitMs: 400});
    const ask = (answer, options, input = {}) => w.call('tools.ask', {...input, ...(answer ? {answer} : {})}, options);
    const q = await errorOf(ask());
    assert.deepEqual([q.code, q.message, q.data.mode, q.data.schema.required], ['input_required', 'Who?', 'form', ['name']]);
    assert.equal(w.app.busy, true);
    const answer = {id: q.data.id, action: 'accept', content: {name: 'Ann'}};
    assert.equal((await errorOf(ask(answer, {lease: 'L2'}))).code, 'unknown_question');
    assert.equal((await errorOf(ask(answer, {}, {arguments: {x: 1}}))).code, 'unknown_question');
    assert.equal((await ask(answer)).content[0].text, 'accept Ann');
    assert.equal(s.stats.done, 1);
    assert.equal((await errorOf(ask(answer))).code, 'unknown_question');
    const again = await errorOf(ask());
    assert.equal((await ask({id: again.data.id, action: 'decline'})).content[0].text, 'decline');
    const old = await errorOf(ask());
    await settle(500);
    assert.equal((await errorOf(ask({id: old.data.id, action: 'decline'}))).code, 'unknown_question');
    assert.equal(s.stats.done, 3);
    assert.ok(s.stats.capabilities.elicitation.form);
  });

  test(`${era}: questions that are off are not offered to the server`, async t => {
    const s = await httpServer(t, era, {extra: true}), w = await world(t, http(s, {questions: {links: false}}));
    const e = await errorOf(w.call('tools.ask'));
    assert.notEqual(e.code, 'input_required');
    assert.equal(s.stats.done, undefined);
  });

  test(`${era}: cancelling, a timeout and a server that is gone`, async t => {
    const s = await httpServer(t, era, {extra: true}), w = await world(t, http(s));
    const abort = new AbortController(), call = errorOf(w.call('tools.wait', {}, {signal: abort.signal}));
    await until(() => s.stats.calls.includes('wait'));
    abort.abort();
    assert.equal((await call).code, 'cancelled');
    await until(() => s.stats.cancelled === 1);
    // The connection is still good for the others.
    assert.equal((await w.call('tools.get_echo', {arguments: {text: 'a'}})).content[0].text, 'a');
    const lost = errorOf(w.call('tools.wait'));
    await until(() => s.stats.calls.filter(c => c === 'wait').length === 2);
    s.http.closeAllConnections(); s.http.close();
    const e = await lost;
    assert.equal(e.code, 'mcp_unavailable');
    assert.match(e.message, /may have done its work/);
  });

  test(`${era}: stdout gets the answer as it is`, async t => {
    const s = await httpServer(t, era, {extra: true}), w = await world(t, http(s));
    const {result, stdout} = await w.call('tools.picture', {raw: true}, {stream: true});
    assert.deepEqual(result, {});
    // The CLI offers the stream to every call: nobody asked for base64 there.
    const usual = await w.call('tools.picture', {}, {stream: true});
    assert.deepEqual([usual.stdout, usual.result.content[1].size], ['', 8]);
    assert.equal((await errorOf(w.call('tools.picture', {raw: true}))).code, 'invalid_input');
    assert.equal(JSON.parse(stdout).content[1].data, Buffer.from('89504e470d0a1a0a', 'hex').toString('base64'));
  });

  test(`${era}: an answer over 64 MiB fails its own call only`, async t => {
    const s = await httpServer(t, era, {extra: true}), w = await world(t, http(s));
    const other = w.call('tools.sleep', {arguments: {ms: 1500}});
    const e = await errorOf(w.call('tools.text', {arguments: {size: 65 * 1024 * 1024}}));
    assert.equal(e.code, 'result_too_large');
    assert.equal((await other).content[0].text, 'slept');
  });
}

test('a server that forgot the session: the call fails, the next one works', async t => {
  const s = await httpServer(t, 'legacy', {extra: true}), w = await world(t, http(s));
  assert.equal((await w.call('tools.count')).content[0].text, '1');
  assert.equal((await w.call('tools.count')).content[0].text, '2');
  s.stats.sessions.clear();
  const e = await errorOf(w.call('tools.count'));
  assert.equal(e.code, 'mcp_unavailable');
  assert.match(e.message, /forgotten the session/);
  assert.equal((await w.call('tools.count')).content[0].text, '1');
});

test('two calls of one older session: nobody is asked for the other', async t => {
  const s = await httpServer(t, 'legacy', {extra: true}), w = await world(t, http(s, {questions: {forms: true}}));
  const slow = w.call('tools.sleep', {arguments: {ms: 500}});
  await until(() => s.stats.calls.includes('sleep'));
  assert.equal((await w.call('tools.ask')).content[0].text, 'cancel');
  await slow;
});

test('a server that sends the user to an address', async t => {
  const s = await httpServer(t, 'legacy', {extra: true}), w = await world(t, http(s));
  const e = await errorOf(w.call('tools.needs_link'));
  assert.deepEqual([e.code, e.data], ['input_required', {mode: 'url', message: 'Sign in first', url: 'https://x.example/in'}]);
  await w.app.methods['mcp.config.set']({config: http(s, {questions: {links: false}})});
  await until(() => w.shown.tools);
  assert.equal((await errorOf(w.call('tools.needs_link'))).code, 'mcp_error');
});

test('a time limit says that the tool may have run', async t => {
  const s = await httpServer(t, 'modern', {extra: true}), w = await world(t, http(s));
  const real = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', () => real.call(AbortSignal, 200));
  const e = await errorOf(w.call('tools.wait'));
  assert.equal(e.code, 'timeout');
  assert.match(e.message, /30 minutes.*may have done its work/);
  await until(() => s.stats.cancelled === 1);
});

test('expose decides what is shown and what works', async t => {
  const s = await httpServer(t, 'modern', {extra: true}), w = await world(t, http(s, {expose: 'use'}));
  await settle(200);
  assert.ok(!Object.keys(w.shown).some(k => k.startsWith('tools')));
  assert.ok(w.shown['mcp.use'] && !w.shown['mcp.file.get']);
  await w.app.methods['mcp.config.set']({config: http(s, {expose: 'methods'})});
  await until(() => w.shown.tools);
  assert.ok(!w.shown['mcp.use'] && w.shown['mcp.file.get']);
  const stream = async () => new PassThrough();
  assert.equal((await errorOf(w.app.methods['mcp.use']({}, {signal: new AbortController().signal, stdin: stream, stdout: stream}))).code, 'disabled');
  await w.app.methods['mcp.config.set']({config: http(s)});
  await until(() => w.shown.tools && w.shown['mcp.use']);
});

test('hidden tools are not methods, and a new rule takes them away', async t => {
  const s = await httpServer(t, 'modern', {extra: true}), w = await world(t, http(s, {tools: {deny: ['get_secret']}}));
  assert.ok(w.shown['tools.get_echo'] && !w.shown['tools.get_secret']);
  assert.equal((await errorOf(w.call('tools.get_secret'))).code, 'not_available');
  await w.app.methods['mcp.config.set']({config: http(s, {tools: {allow: ['count']}})});
  await until(() => !w.shown['tools.get_echo'] && w.shown['tools.count']);
});

test('a changed list of an older server is shown', async t => {
  const s = await httpServer(t, 'legacy', {extra: true}), w = await world(t, http(s));
  await w.call('tools.grow');
  await until(() => w.shown['tools.get_new']);
});

test('the next process shows the stored list and updates nothing', async t => {
  const s = await httpServer(t, 'modern', {extra: true}), a = await world(t, http(s));
  const {file} = (await a.call('tools.picture')).content[1];
  const requests = s.stats.requests;
  const b = await world(t, null, {dir: a.dir});
  // As pappai starts it: with the stored configuration and the features that the first one left.
  const store = Store.fromStdin(JSON.stringify({config: JSON.stringify({v: 1, version: a.store.version, config: a.store.config, secrets: {}})}), async () => {});
  const updates = [], app = createMethods({store, dir: a.dir, online: () => true, runtime: {me: async () => ({id: 'SELF'}), help: async () => a.shown, update: async c => { updates.push(c); }, publish: async () => {}}});
  await app.server.start();
  assert.deepEqual(updates, []);
  assert.equal(s.stats.requests, requests);
  assert.equal(app.busy, false);
  assert.ok(app.find('tools.count'));
  assert.equal((await b.call('mcp.file.get', {file}, {stream: true})).result.size, 8);
  // A restarted APP has only its manifest: everything is told again.
  const fresh = createMethods({store, dir: a.dir, online: () => true, runtime: {me: async () => ({id: 'SELF'}), help: async () => manifest('', '').features, update: async c => { updates.push(c); }, publish: async () => {}}});
  await fresh.server.start();
  assert.ok(updates[0].features['tools.count']);
});

test('stdio: each caller has a process, and questions work', async t => {
  const script = fileURLToPath(new URL('servers/stdio.mjs', import.meta.url));
  const w = await world(t, {transport: 'stdio', command: process.execPath, args: [script, 'extra'], questions: {forms: true}});
  const n = async (lease, tag) => (await w.call('tools.count', {}, {lease, tag})).content[0].text;
  assert.deepEqual([await n('A'), await n('A'), await n('B'), await n('A', {s: '1'})], ['1', '2', '1', '1']);
  const q = await errorOf(w.call('tools.ask'));
  assert.equal(q.code, 'input_required');
  assert.equal((await w.call('tools.ask', {answer: {id: q.data.id, action: 'accept', content: {name: 'Bo'}}})).content[0].text, 'accept Bo');
  assert.equal((await errorOf(w.call('tools.exit'))).code, 'mcp_unavailable');
  assert.equal(await n('L1'), '1');
});

test('names and versions of the catalog', () => {
  const tool = (name, more = {}) => ({name, inputSchema: {type: 'object', $schema: 'https://json-schema.org/draft/2020-12/schema'}, ...more});
  const make = (tools, config = {}) => catalog({tools, capabilities: {tools: {}}}, {transport: 'http', ...config});
  const c = make([tool('b c', {description: 'First.\nSecond.'}), tool('b/c'), tool('a.b'), tool('a..b'), tool('out', {outputSchema: {type: 'array'}, annotations: {readOnlyHint: true}})]);
  assert.deepEqual([...c.names], [['tools.a._.b', 'a..b'], ['tools.a.b', 'a.b'], ['tools.b_c', 'b c'], ['tools.b_c-2', 'b/c'], ['tools.out', 'out']]);
  assert.match(c.features['tools.b_c'].description, /^First\. \(the tool "b c"\)$/);
  assert.equal(c.features['tools.b_c'].doc, 'First.\nSecond.');
  assert.equal(c.features['tools.out'].hints['result.structured'].content.type, 'array');
  assert.equal(c.features['tools.out'].readOnly, true);
  assert.equal(c.features['tools.a.b'].timeoutMs, 31 * 60_000);
  assert.ok(!c.features.resources && !c.features.prompts);
  // An agent that sees only the document must learn how to see the methods.
  assert.match(c.features.tools.description, /`tools\.\*\*`/);
  assert.match(c.features.tools.doc, /^Each tool .*`tools\.\*\*`/);
  // It stands in every method: a server may have a hundred.
  assert.ok(JSON.stringify(c.features['tools.out'].schema).length < 520, `${JSON.stringify(c.features['tools.out'].schema).length}`);
  assert.equal(make([tool('x'), tool('y')]).version, make([tool('y'), tool('x')]).version);
  assert.notEqual(make([tool('x')]).version, make([tool('x', {description: 'd'})]).version);
  assert.notEqual(make([tool('x')]).version, make([tool('x')], {timeoutMinutes: 5}).version);
  assert.deepEqual(make([tool('x')], {expose: 'use'}).features, {});
});

test('a configuration that comes while the list is being read gets its own list', async t => {
  const a = await httpServer(t, 'modern', {extra: true}), b = await httpServer(t, 'legacy');
  const w = await world(t), real = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, init) => { if (String(url) === a.url) await settle(200); return real(url, init); });
  await w.app.methods['mcp.config.set']({config: http(a)});
  await settle(100);
  await w.app.methods['mcp.config.set']({config: http(b)});
  await until(() => w.shown['tools.get_echo'] && !w.shown['tools.count']);
});

test('a server that was down when it was configured shows its methods after a successful test', async t => {
  const w = await world(t), s = await httpServer(t, 'modern', {extra: true});
  let up = false;
  const real = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (...args) => (up ? real(...args) : Promise.reject(new TypeError('down'))));
  await w.app.methods['mcp.config.set']({config: http(s)});
  await until(() => w.logs.length);
  up = true;
  assert.equal((await w.call('mcp.test')).ok, true);
  await until(() => w.shown['tools.count']);
});
