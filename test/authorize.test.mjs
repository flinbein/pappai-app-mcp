import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { authorize, commandEnv } from '../src/authorize.mjs';

const settle = (ms = 40) => new Promise(r => setTimeout(r, ms));
function terminal() {
  const input = new PassThrough(), output = new PassThrough();
  let shown = '';
  output.on('data', d => { shown += d; });
  return {input, output, get shown() { return shown; }, type: line => input.write(line + '\n'),
    until: async re => { for (let i = 0; i < 300; i++) { if (re.test(shown)) return; await settle(20); } throw new Error(`${re} not in ${shown}`); }};
}
const err = (code, message = code) => Object.assign(new Error(message), {code});
const oauthState = {config: {transport: 'http', url: 'https://x', auth: {type: 'oauth', redirect: 'paste'}}, secrets: {}};

test('OAuth: a wrong address is explained and asked again', async () => {
  const t = terminal(), finished = [];
  const call = async (method, input) => {
    if (method === 'mcp.authorize.start') return {url: 'https://as.example/authorize?x=1', redirect: 'paste', expiresAt: new Date(Date.now() + 60_000).toISOString()};
    if (method === 'mcp.status') return {auth: 'missing'};
    finished.push(input.url);
    if (finished.length === 1) throw err('invalid_url', 'Expected the whole address');
    return {auth: 'ok'};
  };
  const done = authorize({state: oauthState, call, input: t.input, output: t.output, terminal: false, pollMs: 20});
  await t.until(/https:\/\/as\.example\/authorize\?x=1/);
  t.type('nonsense');
  await t.until(/Expected the whole address/);
  t.type('http://localhost:33418/callback?code=1&state=2');
  assert.equal(await done, 0);
  assert.deepEqual(finished, ['nonsense', 'http://localhost:33418/callback?code=1&state=2']);
  assert.match(t.shown, /Signed in/);
});

test('OAuth: with redirect app the terminal notices the finished sign-in', async () => {
  const t = terminal();
  let signedInAt = '2026-01-01T00:00:00.000Z';
  const call = async method => method === 'mcp.status' ? {auth: 'ok', signedInAt} : {url: 'https://as.example/a', redirect: 'app', expiresAt: new Date(Date.now() + 60_000).toISOString()};
  const done = authorize({state: oauthState, call, input: t.input, output: t.output, terminal: false, pollMs: 20});
  await t.until(/as\.example/);
  await settle(100);
  assert.ok(!/Signed in/.test(t.shown), 'an earlier sign-in does not count');
  signedInAt = '2026-01-02T00:00:00.000Z';
  assert.equal(await done, 0);
});

test('a failed start and an expired one end with an error', async () => {
  const t = terminal();
  assert.equal(await authorize({state: oauthState, call: async m => { if (m === 'mcp.status') return {}; throw err('client_id_required', 'register one'); }, input: t.input, output: t.output, terminal: false}), 1);
  assert.match(t.shown, /register one/);
  const late = terminal();
  assert.equal(await authorize({state: oauthState, call: async m => m === 'mcp.status' ? {} : {url: 'https://a.example', redirect: 'paste', expiresAt: new Date(Date.now() + 100).toISOString()}, input: late.input, output: late.output, terminal: false, pollMs: 20}), 1);
  assert.match(late.shown, /expired/);
  const none = terminal();
  assert.equal(await authorize({state: {config: null}, call: async () => ({}), input: none.input, output: none.output, terminal: false}), 1);
  assert.match(none.shown, /not configured/);
});

const LOGIN = `
const http = require('node:http');
const s = http.createServer((q, r) => { r.end('done'); console.log('GOT ' + q.url); process.exit(0); });
s.listen(0, '127.0.0.1', () => console.log('PORT=' + s.address().port));
process.stdin.on('data', d => console.log('TYPED ' + String(d).trim() + ' ' + (process.env.KEY || '') + ' ' + (process.env.MCP_APP_CONFIG || 'clean')));
`;
const commandState = (script = LOGIN) => ({config: {transport: 'stdio', command: 'x', env: {KEY: {secret: 'K'}, PLAIN: 'p'}, auth: {type: 'command', login: {command: process.execPath, args: ['-e', script]}}}, secrets: {K: 'k-value'}});

test('a login program gets the lines, and an address on localhost goes to its port', async t => {
  const w = terminal();
  let outside = 0;
  const other = createServer((_, r) => { outside++; r.end(); }).listen(0, '0.0.0.0');
  await settle();
  t.after(() => other.close());
  const done = authorize({state: commandState(), call: async () => ({}), input: w.input, output: w.output, terminal: false, env: {PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, MCP_APP_CONFIG: 'leak'}});
  await w.until(/PORT=\d+/);
  const port = /PORT=(\d+)/.exec(w.shown)[1];
  w.type('hello');
  await w.until(/TYPED hello k-value clean/);
  w.type(`http://example.com:${other.address().port}/cb?code=1`);
  await w.until(/TYPED http:\/\/example\.com/);
  assert.equal(outside, 0);
  w.type(`http://localhost:${port}/cb?code=1`);
  assert.equal(await done, 0);
  assert.match(w.shown, /GOT \/cb\?code=1/);
  assert.match(w.shown, /Signed in/);
});

test('a login program that fails, is missing or is interrupted', async () => {
  const w = terminal();
  assert.equal(await authorize({state: commandState('process.exit(4)'), call: async () => ({}), input: w.input, output: w.output, terminal: false}), 4);
  const missing = commandState();
  missing.config.auth.login = {command: '/no/such/login'};
  const m = terminal();
  assert.equal(await authorize({state: missing, call: async () => ({}), input: m.input, output: m.output, terminal: false}), 1);
  assert.match(m.shown, /no\/such\/login/);
  const i = terminal(), abort = new AbortController();
  const done = authorize({state: commandState('console.log("up"); setInterval(() => {}, 1000)'), call: async () => ({}), input: i.input, output: i.output, terminal: false, interrupt: abort.signal});
  await i.until(/up/);
  abort.abort();
  assert.equal(await done, 130);
});

test('the environment of the server, without the stored configuration', () => {
  assert.deepEqual(commandEnv(commandState(), {A: '1', MCP_APP_CONFIG: 'x'}), {A: '1', KEY: 'k-value', PLAIN: 'p'});
});
