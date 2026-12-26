import assert from 'node:assert/strict';
import test from 'node:test';
import { createMethods } from '../src/methods.mjs';
import { OAuth, PASTE_URI } from '../src/oauth.mjs';
import { Store } from '../src/store.mjs';
import { Upstream } from '../src/upstream.mjs';
import { oauthServer } from './servers/oauth.mjs';

async function world(t, options = {}, auth = {}, secrets) {
  const s = await oauthServer(t, options);
  const saved = {config: '', oauth: ''};
  const open = () => { const store = Store.fromStdin(JSON.stringify(saved), async (k, v) => { saved[k] = v ?? ''; }); const oauth = new OAuth(store, {now: () => clock.now}); return {store, oauth, upstream: new Upstream(store, {oauth})}; };
  const clock = {now: Date.now()};
  const w = open();
  await w.store.setConfig({config: {transport: 'http', url: s.url, auth: {type: 'oauth', ...auth}}, secrets});
  const login = async () => w.oauth.finish({url: s.agree((await w.oauth.start({redirectUri: PASTE_URI})).url)});
  return {...w, s, saved, open, login, clock};
}
const tools = async (t, upstream) => { const c = await upstream.connect({}); t.after(() => c.close()); return c.listTools(); };

test('discovers, registers, authorizes with PKCE and resource', async t => {
  const w = await world(t);
  await assert.rejects(w.upstream.connect({}), {code: 'auth_missing'});
  assert.equal(w.oauth.state, 'missing');
  const {url, expiresAt} = await w.oauth.start({redirectUri: PASTE_URI});
  assert.equal(Date.parse(expiresAt), w.clock.now + 600_000);
  assert.deepEqual(await w.oauth.finish({url: w.s.agree(url)}), {auth: 'ok'});
  const q = w.s.stats.authorized[0];
  assert.equal(q.code_challenge_method, 'S256');
  assert.equal(q.resource, w.s.url);
  assert.equal(q.scope, 'read');
  assert.equal(q.client_id, 'client-1');
  assert.deepEqual(w.s.stats.registered[0].redirect_uris, [PASTE_URI]);
  assert.equal(w.s.stats.registered[0].client_name, 'pappai');
  assert.equal(w.s.stats.tokenRequests[0].resource, w.s.url);
  assert.ok((await tools(t, w.upstream)).tools.length);
  assert.equal(w.oauth.state, 'ok');
  // The next sign-in uses the same client.
  await w.login();
  assert.equal(w.s.stats.registered.length, 1);
});

test('a preset clientId skips registration, and none to register with is explained', async t => {
  const w = await world(t, {registration: false}, {clientId: 'preset', clientSecret: {secret: 'CS'}, scopes: ['write']}, {CS: 'cs-value'});
  await w.login();
  assert.equal(w.s.stats.authorized[0].client_id, 'preset');
  assert.equal(w.s.stats.authorized[0].scope, 'write');
  assert.equal(w.s.stats.tokenRequests[0].client_secret, 'cs-value');
  const other = await world(t, {registration: false});
  await assert.rejects(other.oauth.start({redirectUri: PASTE_URI}), {code: 'client_id_required'});
});

test('a server that knows only confidential clients gets one', async t => {
  const w = await world(t, {methods: ['client_secret_post']});
  await w.login();
  assert.equal(w.s.stats.registered[0].token_endpoint_auth_method, 'client_secret_post');
  assert.equal(w.s.stats.tokenRequests[0].client_secret, 'issued-secret');
});

test('a wrong, repeated or late answer is refused', async t => {
  const w = await world(t);
  const start = async () => (await w.oauth.start({redirectUri: PASTE_URI})).url;
  const state = {code: 'invalid_state'};
  await assert.rejects(w.oauth.finish({url: `${PASTE_URI}?code=1&state=2`}), state);
  let back = w.s.agree(await start(), {state: 'other'});
  await assert.rejects(w.oauth.finish({url: back}), state);
  await assert.rejects(w.oauth.finish({url: 'not an address'}), {code: 'invalid_url'});
  back = w.s.agree(await start());
  await w.oauth.finish({url: back});
  await assert.rejects(w.oauth.finish({url: back}), state);
  const first = w.s.agree(await start());
  await start();
  await assert.rejects(w.oauth.finish({url: first}), state);
  back = w.s.agree(await start());
  w.clock.now += 600_001;
  await assert.rejects(w.oauth.finish({url: back}), state);
  back = w.s.agree(await start());
  await w.store.setConfig({config: w.store.config});
  await assert.rejects(w.oauth.finish({url: back}), state);
});

test('an error in the returned address and a code of another issuer are refused', async t => {
  const w = await world(t);
  const start = async () => (await w.oauth.start({redirectUri: PASTE_URI})).url;
  await assert.rejects(w.oauth.finish({url: w.s.agree(await start(), {code: null, error: 'access_denied', error_description: 'No'})}), {code: 'authorization_denied', message: /access_denied.*No/});
  await assert.rejects(w.oauth.finish({url: w.s.agree(await start(), {iss: 'https://evil.example'})}), {code: 'authorization_failed'});
  assert.equal(w.s.stats.tokenRequests.length, 0);
  assert.equal(w.store.oauth, null);
});

test('parallel 401s refresh once', async t => {
  const w = await world(t);
  await w.login();
  const clients = await Promise.all([w.upstream.connect({}), w.upstream.connect({})]);
  t.after(() => clients.forEach(c => c.close()));
  w.s.state.access.clear();
  w.clock.now += 60_000;
  const lists = await Promise.all(clients.flatMap(c => [c.request({method: 'tools/list'}), c.request({method: 'tools/list'})]));
  assert.ok(lists.every(l => l.tools.length));
  assert.equal(w.s.stats.refreshes, 1);
});

test('a token is refreshed before it expires, and the rotated one survives a restart', async t => {
  const w = await world(t);
  await w.login();
  w.clock.now += 3_550_000;
  await tools(t, w.upstream);
  assert.equal(w.s.stats.refreshes, 1);
  const again = w.open();
  assert.equal(again.store.oauth.tokens.refresh_token, w.s.state.refresh);
  w.clock.now += 3_550_000;
  await tools(t, again.upstream);
  assert.equal(w.s.stats.refreshes, 2);
});

test('invalid_grant expires the login, a network failure does not', async t => {
  const w = await world(t);
  await w.login();
  w.s.state.access.clear();
  w.clock.now += 60_000;
  w.s.state.down = true;
  await assert.rejects(w.upstream.connect({}), {code: 'mcp_unavailable'});
  assert.equal(w.oauth.state, 'ok');
  w.s.state.down = false;
  w.s.state.refresh = 'another';
  await assert.rejects(w.upstream.connect({}), {code: 'auth_missing'});
  assert.equal(w.oauth.state, 'expired');
  assert.equal(w.open().oauth.state, 'expired');
  await w.login();
  assert.equal(w.oauth.state, 'ok');
});

test('a refresh that ends after the logout does not bring the login back', async t => {
  const w = await world(t);
  await w.login();
  w.clock.now += 3_590_000;
  const refreshing = w.oauth.token().catch(() => {});
  await new Promise(r => setTimeout(r, 10));
  await w.store.setOauth(null);
  await refreshing;
  assert.equal(w.store.oauth, null);
  assert.equal(w.saved.oauth, '');
});

test('logout revokes, and forgets even when the revocation fails', async t => {
  const w = await world(t);
  await w.login();
  const token = w.s.state.refresh;
  assert.deepEqual(await w.oauth.logout(), {revoked: true});
  assert.deepEqual(w.s.stats.revoked, [token]);
  assert.equal(w.oauth.state, 'missing');
  await w.login();
  w.s.state.down = true;
  assert.deepEqual(await w.oauth.logout(), {revoked: false});
  assert.equal(w.saved.oauth, '');
  assert.deepEqual(await w.oauth.logout(), {revoked: false});
});

test('a sign-in that ends during a change of the address does not reach the new server', async t => {
  const s = await oauthServer(t);
  const saved = {config: '', oauth: ''};
  let gate = null;
  const store = Store.fromStdin('', async (k, v) => { if (k === 'config' && gate) await gate; saved[k] = v ?? ''; });
  const oauth = new OAuth(store);
  await store.setConfig({config: {transport: 'http', url: s.url, auth: {type: 'oauth'}}});
  const back = s.agree((await oauth.start({redirectUri: PASTE_URI})).url);
  let release;
  gate = new Promise(r => { release = r; });
  const changing = store.setConfig({config: {transport: 'http', url: 'https://other.example/mcp', auth: {type: 'oauth'}}});
  const finishing = assert.rejects(oauth.finish({url: back}), {code: 'invalid_state'});
  await new Promise(r => setTimeout(r, 100));
  release();
  await changing;
  await finishing;
  assert.equal(store.oauth, null);
  assert.equal(saved.oauth, '');
  assert.equal(s.stats.revoked.length, 1, 'the tokens nobody keeps are revoked');
});

test('a logout during the sign-in wins', async t => {
  const w = await world(t);
  await w.login();
  const back = w.s.agree((await w.oauth.start({redirectUri: PASTE_URI})).url);
  const finishing = w.oauth.finish({url: back}).then(() => 'in', e => e.code);
  await w.oauth.logout();
  assert.equal(await finishing, 'invalid_state');
  assert.equal(w.oauth.state, 'missing');
});

test('a client that the server forgot is registered again', async t => {
  const w = await world(t);
  await w.login();
  w.clock.now += 3_590_000;
  w.s.state.error = 'invalid_client';
  await assert.rejects(w.upstream.connect({}), {code: 'auth_missing'});
  assert.equal(w.oauth.state, 'expired');
  w.s.state.error = null;
  await w.login();
  assert.equal(w.s.stats.registered.length, 2);
  assert.equal(w.oauth.state, 'ok');
});

test('a token that lives less than a minute is not refreshed at every request', async t => {
  const w = await world(t, {expiresIn: 40});
  await w.login();
  for (let i = 0; i < 5; i++) { w.clock.now += 2000; await w.oauth.token(); }
  assert.equal(w.s.stats.refreshes, 0);
  w.clock.now += 15_000;
  await w.oauth.token();
  assert.equal(w.s.stats.refreshes, 1);
});

test('a server of 2026 that wants a new sign-in is told apart from a broken one', async t => {
  const s = await oauthServer(t, {era: 'modern'});
  const store = Store.fromStdin('', async () => {});
  const {methods, oauth} = createMethods({store, runtime: {publish: async () => {}}});
  await store.setConfig({config: {transport: 'http', url: s.url, auth: {type: 'oauth'}}});
  await oauth.finish({url: s.agree((await oauth.start({redirectUri: PASTE_URI})).url)});
  const {signal} = new AbortController();
  assert.equal((await methods['mcp.test']({}, {signal})).ok, true);
  await oauth.logout();
  // The era is known now, so the refusal comes to the first request and not to the connection.
  assert.equal((await methods['mcp.test']({}, {signal})).error.code, 'auth_missing');
});
