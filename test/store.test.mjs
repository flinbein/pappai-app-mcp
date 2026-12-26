import assert from 'node:assert/strict';
import test from 'node:test';
import { redactor } from '../src/redact.mjs';
import { Store } from '../src/store.mjs';

const http = {transport: 'http', url: 'https://mcp.example.com/mcp', auth: {type: 'bearer', secret: 'TOKEN'}};
const oauth = {...http, auth: {type: 'oauth'}};
function world() {
  const saved = {config: '', oauth: ''}, writes = [];
  let fail = null;
  const setSecret = async (key, value) => { await null; if (fail) throw fail; writes.push(key); saved[key] = value ?? ''; };
  const open = () => Store.fromStdin(JSON.stringify(saved), setSecret);
  return {saved, writes, open, store: open(), fail: e => { fail = e; }};
}

test('a value is stored before it is used, and state survives a restart', async () => {
  const w = world();
  assert.equal(w.store.config, null);
  assert.equal(w.store.version, 0);
  assert.deepEqual(await w.store.setConfig({config: http}), {version: 1, missingSecrets: ['TOKEN']});
  assert.deepEqual(await w.store.setConfig({config: http, secrets: {TOKEN: 's3cret'}, baseVersion: 1}), {version: 2, missingSecrets: []});
  w.fail(new Error('database'));
  await assert.rejects(w.store.setConfig({config: {...http, url: 'https://other.example/'}}), /database/);
  assert.equal(w.store.config.url, http.url);
  w.fail(null);
  const again = w.open();
  assert.equal(again.version, 2);
  assert.equal(again.secret('TOKEN'), 's3cret');
  assert.deepEqual(again.config, w.store.config);
});

test('two sets do not interleave, and an older base is refused', async () => {
  const w = world();
  const all = await Promise.allSettled([1, 2, 3].map(() => w.store.setConfig({config: http, baseVersion: 0})));
  assert.deepEqual(all.map(r => r.status), ['fulfilled', 'rejected', 'rejected']);
  assert.equal(all[1].reason.code, 'version_conflict');
  assert.equal(w.store.version, 1);
});

test('secrets: unnamed ones stay, null deletes, unused ones go, unknown names are refused', async () => {
  const w = world();
  const two = {...http, auth: {type: 'headers', headers: {A: {secret: 'A'}, B: {secret: 'B'}}}};
  await w.store.setConfig({config: two, secrets: {A: '1', B: '2'}});
  assert.deepEqual((await w.store.setConfig({config: two, secrets: {A: null}})).missingSecrets, ['A']);
  assert.equal(w.store.secret('B'), '2');
  await w.store.setConfig({config: http});
  assert.ok(!w.saved.config.includes('"B"'));
  await assert.rejects(w.store.setConfig({config: http, secrets: {TYPO: 'x'}}), {code: 'invalid_config', data: {path: '/secrets/TYPO'}});
  await assert.rejects(w.store.setConfig({config: http, secrets: {TOKEN: 5}}), {code: 'invalid_config'});
  await assert.rejects(w.store.setConfig({config: http, secrets: {TOKEN: 'x'.repeat(70_000)}}), {code: 'config_too_large'});
});

test('a changed url or auth forgets the tokens, a changed filter does not', async () => {
  const w = world(), changes = [];
  w.store.onConfigChange(() => changes.push(w.store.version));
  await w.store.setConfig({config: oauth});
  await w.store.setOauth({tokens: {access_token: 'at'}});
  await w.store.setConfig({config: {...oauth, tools: {deny: ['x']}}});
  assert.equal(w.store.oauth.tokens.access_token, 'at');
  await w.store.setConfig({config: {...oauth, url: 'https://other.example/mcp'}});
  assert.equal(w.store.oauth, null);
  assert.equal(w.saved.oauth, '');
  assert.deepEqual(changes, [1, 2, 3]);
});

test('the same auth with its fields in another order keeps the tokens', async () => {
  const w = world();
  await w.store.setConfig({config: {...oauth, auth: {type: 'oauth', clientId: 'c', scopes: ['s']}}});
  await w.store.setOauth({tokens: {access_token: 'at'}});
  await w.store.setConfig({config: {...oauth, auth: {scopes: ['s'], clientId: 'c', type: 'oauth'}}});
  assert.equal(w.store.oauth?.tokens.access_token, 'at');
});

test('no secret leaves the app', async () => {
  const w = world();
  const value = 'pa ss/w+rd=1';
  await w.store.setConfig({config: http, secrets: {TOKEN: value}});
  await w.store.setOauth({client: {client_id: 'cid', client_secret: 'client-s3cret'}, tokens: {access_token: 'access-1', refresh_token: 'refresh-1'}});
  const clean = redactor(w.store);
  const text = [value, encodeURIComponent(value), Buffer.from(value).toString('base64'), Buffer.from('cid:client-s3cret').toString('base64'),
    'client-s3cret', 'access-1', 'refresh-1'].map(v => `Authorization: Bearer ${v}!`).join('\n');
  assert.equal(clean(text), Array(7).fill('Authorization: Bearer ***!').join('\n'));
  assert.equal(clean('nothing here'), 'nothing here');
});

test('a replaced value is still kept out of late errors, whatever its characters', async () => {
  const w = world();
  await w.store.setConfig({config: http, secrets: {TOKEN: 'old-s3cret'}});
  await w.store.setOauth({tokens: {access_token: 'old-access'}});
  await w.store.setConfig({config: http, secrets: {TOKEN: 'qu"ote\\d'}});
  await w.store.setOauth(null);
  const clean = redactor(w.store);
  assert.equal(clean('Bearer old-s3cret, old-access'), 'Bearer ***, ***');
  assert.deepEqual(clean.value({a: ['x qu"ote\\d', 12345, null], b: {c: true}}), {a: ['x ***', 12345, null], b: {c: true}});
});
