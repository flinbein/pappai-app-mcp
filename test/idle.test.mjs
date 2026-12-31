import assert from 'node:assert/strict';
import test from 'node:test';
import { endWhenIdle } from '../src/idle.mjs';
import { createMethods } from '../src/methods.mjs';
import { Store } from '../src/store.mjs';
import { oauthServer } from './servers/oauth.mjs';

const settle = ms => new Promise(r => setTimeout(r, ms));

test('a process ends after a quiet time, not while it is busy, and goes on when it is refused', async t => {
  let busy = true, ends = 0;
  const idle = endWhenIdle(() => busy, async () => { ends++; if (ends === 1) throw new Error('refused'); }, {idleMs: 150, everyMs: 10});
  t.after(() => idle.stop());
  await settle(300);
  assert.equal(ends, 0);
  busy = false;
  await settle(80);
  idle.touch();
  await settle(100);
  assert.equal(ends, 0);
  await settle(120);
  assert.equal(ends, 1);
  await settle(250);
  assert.equal(ends, 2);
  await settle(250);
  assert.equal(ends, 2);
});

test('a sign-in that has begun keeps the process', async t => {
  const s = await oauthServer(t);
  const store = Store.fromStdin('', async () => {}), app = createMethods({store, online: () => true, runtime: {publish: async () => {}, me: async () => ({id: 'S'})}});
  await store.setConfig({config: {transport: 'http', url: s.url, auth: {type: 'oauth', redirect: 'paste'}}});
  assert.equal(app.busy, false);
  await app.methods['mcp.authorize.start']({}, {signal: new AbortController().signal});
  assert.equal(app.busy, true);
});
