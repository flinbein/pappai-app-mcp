import assert from 'node:assert/strict';
import test from 'node:test';
import { callerOf, Connections, ownerOf } from '../src/connections.mjs';
import { storeWith } from './store-with.mjs';
import { Upstream } from '../src/upstream.mjs';
import { httpServer } from './servers/mcp.mjs';

const settle = (ms = 50) => new Promise(r => setTimeout(r, ms));
const until = async fn => { for (let i = 0; i < 300; i++) { if (await fn()) return; await settle(10); } assert.fail(`never: ${fn}`); };
const count = client => client.callTool({name: 'count', arguments: {}}).then(r => r.content[0].text);
async function world(t, era, config = {}) {
  const s = await httpServer(t, era, {extra: true});
  const store = await storeWith({transport: 'http', url: s.url, ...config}), upstream = new Upstream(store);
  const connections = new Connections({store, upstream});
  t.after(() => connections.closeAll(new Error('end')));
  return {s, store, connections};
}

test('a caller is a lease or a node, with its tag', () => {
  assert.equal(ownerOf({from: 'N', lease: null}), 'N');
  assert.equal(ownerOf({from: 'N', lease: 'L'}), 'L');
  assert.equal(callerOf({from: 'N', lease: 'L', tag: {a: '1', b: '2'}}), callerOf({from: 'M', lease: 'L', tag: {b: '2', a: '1'}}));
  assert.notEqual(callerOf({from: 'N', lease: 'L', tag: {a: '1'}}), callerOf({from: 'N', lease: 'L', tag: null}));
});

test('a server of 2026 over http has one connection for everybody', async t => {
  const {connections} = await world(t, 'modern');
  const seen = new Set();
  await Promise.all(['a', 'b', 'c', 'a'].map(c => connections.run(c, async client => { seen.add(client); await settle(); })));
  assert.equal(seen.size, 1);
  assert.equal(connections.size, 1);
});

test('an older server gets a session for every caller, also when they come together', async t => {
  const {s, connections} = await world(t, 'legacy');
  const first = await Promise.all(['a', 'b', 'a'].map(c => connections.run(c, count)));
  assert.deepEqual(first.sort(), ['1', '1', '2']);
  assert.equal(await connections.run('a', count), '3');
  assert.equal(await connections.run('b', count), '2');
  assert.equal(s.stats.sessions.size, 2);
});

test('an idle connection closes, a busy one does not', async t => {
  const {store, connections, s} = await world(t, 'legacy', {idleMinutes: 1});
  t.mock.timers.enable({apis: ['setTimeout']});
  let release;
  const busy = connections.run('a', () => new Promise(r => { release = r; }));
  await new Promise(r => { const i = setInterval(() => { if (release) { clearInterval(i); r(); } }, 5); });
  t.mock.timers.tick(120_000);
  assert.equal(connections.size, 1);
  release();
  await busy;
  t.mock.timers.tick(59_000);
  assert.equal(connections.size, 1);
  t.mock.timers.tick(2000);
  t.mock.timers.reset();
  await until(() => connections.size === 0 && s.stats.sessions.size === 0);
  assert.equal(store.config.idleMinutes, 1);
});

test('over the limit the longest idle connection goes, and busy ones refuse', async t => {
  const {connections} = await world(t, 'legacy', {connections: 2});
  await connections.run('a', count);
  await connections.run('b', count);
  await connections.run('a', count);
  assert.equal(await connections.run('c', count), '1');
  assert.equal(await connections.run('a', count), '3');
  let release;
  const wait = new Promise(r => { release = r; });
  const both = [connections.run('a', () => wait), connections.run('c', () => wait)];
  await settle();
  await assert.rejects(connections.run('d', count), {code: 'too_many_connections'});
  release();
  await Promise.all(both);
  assert.equal(await connections.run('d', count), '1');
});

test('a failed connection is not kept, and closeAll ends the calls', async t => {
  const {store, connections} = await world(t, 'legacy');
  const {config} = store;
  await store.setConfig({config: {...config, url: 'http://127.0.0.1:1/mcp'}});
  await assert.rejects(connections.run('a', count), {code: 'mcp_unavailable'});
  await until(() => connections.size === 0);
  connections.closeAll(new Error('changed'));
  await store.setConfig({config});
  assert.equal(await connections.run('a', count), '1');
  const call = connections.run('a', client => client.callTool({name: 'wait', arguments: {}}));
  await settle();
  connections.closeAll(new Error('changed'));
  await assert.rejects(call);
  await until(() => connections.size === 0);
  assert.equal(await connections.run('a', count), '1');
});

test('the signal of one caller does not end the connection that others wait for', async t => {
  const {connections} = await world(t, 'modern');
  const abort = new AbortController();
  const a = connections.run('a', count, {signal: abort.signal}), b = connections.run('b', count);
  abort.abort(new Error('gone'));
  await assert.rejects(a, /gone/);
  assert.equal(await b, '1');
});
