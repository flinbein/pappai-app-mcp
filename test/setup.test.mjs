import assert from 'node:assert/strict';
import test from 'node:test';
import { testScreen } from '@flinbein/pappai-tui/testing';
import { createMethods } from '../src/methods.mjs';
import { openSetup } from '../src/setup/app.mjs';
import { Store } from '../src/store.mjs';
import { httpServer } from './servers/mcp.mjs';
import { oauthServer } from './servers/oauth.mjs';

const ctrl = {ctrl: true}, SECRET = 'val-ue-9';
async function world(t, {config, secrets, signIn = async () => 1, size, wrap = f => f, online = () => true, access = {network: true, http: true, url: 'https://app.example/'}} = {}) {
  const store = Store.fromStdin('', async () => {}), log = [];
  const {methods} = createMethods({store, runtime: {publish: async () => {}, me: async () => ({id: 'SELF'}), call: async () => ({url: null})}, online});
  if (config) await store.setConfig({config, secrets});
  const real = async (name, input = {}) => {
    log.push([name, input]);
    // As over the wire: what the form holds is not what the APP holds.
    return structuredClone(await methods[name](structuredClone(input), {signal: new AbortController().signal}));
  };
  const s = await testScreen(size);
  const seen = [], frame = async () => { const f = await s.frame(); seen.push(f); return f; };
  t.after(async () => { await s.close(); for (const f of seen) assert.ok(!f.includes(SECRET), 'a secret is on the screen'); });
  const w = {...s, frame, store, methods, log, exits: 0};
  w.shell = await openSetup(s.renderer, {id: 'SELF', call: wrap(real, w), signIn: () => signIn(w), access: async () => ({...access}), accessMs: 20, onExit: () => { w.exits++; }});
  w.until = async pattern => { for (let i = 0; i < 100; i++) { const f = await frame(); if (pattern.test(f)) return f; await new Promise(r => setTimeout(r, 20)); } assert.fail(`${pattern} did not appear:\n${await frame()}`); };
  w.focus = key => { assert.ok(w.shell.ui.focusKey(key), `no field ${key}`); return frame(); };
  w.fill = async (key, text) => { await w.focus(key); await s.key('u', ctrl); await s.key('k', ctrl); await s.type(text); };
  w.save = async (pattern = /Saved\./) => { await s.key('s', ctrl); return w.until(pattern); };
  await frame();
  return w;
}
const url = 'https://x.example/mcp', bearer = {transport: 'http', url, auth: {type: 'bearer', secret: 'T'}};

test('an http connection with a token is set up from nothing with the mouse and the keys', async t => {
  const w = await world(t);
  assert.match(await w.frame(), /✓ saved/);
  await w.click('URL', 5, 2);
  await w.type(url);
  assert.match(await w.frame(), /● unsaved/);
  await w.click('Sign-in');
  await w.click('No sign-in');
  await w.click('Bearer token');
  await w.click('Token ', 3, 2);
  await w.paste(` ${SECRET}\n`);
  await w.save();
  assert.deepEqual(await w.methods['mcp.config.get'](), {config: {transport: 'http', url, auth: {type: 'bearer', secret: 'TOKEN'}}, version: 1, secrets: [{name: 'TOKEN', set: true}]});
  assert.equal(w.store.secret('TOKEN'), SECRET);
  assert.match(await w.frame(), /•••••• set, type to replace/);
  assert.match(await w.frame(), /✓ saved/);
});

test('a stdio connection with arguments, variables and a secret', async t => {
  const w = await world(t, {size: {width: 80, height: 30}});
  await w.focus('transport'); await w.key('enter'); await w.key('down'); await w.key('enter');
  await w.fill('command', 'node');
  await w.focus('args'); await w.type('server.mjs'); await w.key('enter'); await w.type('a b');
  await w.focus('env:add'); await w.key('enter');
  await w.type('HOME'); await w.key('tab'); await w.type('/workspace');
  await w.focus('env:add'); await w.key('enter');
  await w.type('API_KEY'); await w.key('tab'); await w.key('tab'); await w.key('space');
  await w.focus('env:1:value'); await w.type(SECRET); await w.frame();
  await w.save();
  assert.deepEqual(w.store.config, {transport: 'stdio', command: 'node', args: ['server.mjs', 'a b'], env: {HOME: '/workspace', API_KEY: {secret: 'API_KEY'}}, auth: {type: 'none'}});
  assert.equal(w.store.secret('API_KEY'), SECRET);
  await w.focus('env:0:del'); await w.key('enter');
  await w.save();
  assert.deepEqual(w.store.config.env, {API_KEY: {secret: 'API_KEY'}});
  assert.equal(w.store.secret('API_KEY'), SECRET);
});

test('a variable that stops being a secret does not show what was typed', async t => {
  const w = await world(t, {config: {transport: 'stdio', command: 'x', env: {K: {secret: 'K'}}}, secrets: {K: 'old'}});
  await w.focus('env:0:value'); await w.type(SECRET);
  await w.focus('env:0:secret'); await w.key('space');
  await w.frame();
  await w.type(' ');
  await w.focus('env:0:value'); await w.type('plain');
  await w.focus('env:0:secret');
});

test('an error of the configuration leads to its field', async t => {
  const w = await world(t);
  await w.fill('url', 'http://x.example');
  await w.shell.go('auth');
  const f = await w.save(/expected an https URL/);
  assert.match(f, /Where the server is/);
  assert.equal(w.shell.ui.focused().key, 'url');
  assert.ok((await w.at('expected an https URL')).y - (await w.at('URL')).y === 4, f);
  await w.type('x');
  assert.doesNotMatch((await w.frame()).split('\n').slice(0, -3).join('\n'), /expected an https URL/);
});

test('rows without a name are not lost silently', async t => {
  const w = await world(t, {config: bearer, secrets: {T: SECRET}});
  await w.shell.go('auth');
  await w.focus('type'); await w.key('enter'); await w.key('down'); await w.key('enter');
  await w.focus('header:0:value'); await w.type('v');
  await w.shell.go('connection');
  await w.save(/Enter a name/);
  assert.equal(w.shell.ui.focused().key, 'header:0:name');
  assert.equal(w.store.version, 1);
});

test('signing in: only what is saved, on the plain terminal, and the state is read again', async t => {
  const s = await oauthServer(t);
  let runs = 0;
  const w = await world(t, {config: {transport: 'http', url: s.url}, signIn: async w => {
    runs++;
    if (runs === 1) return 1;
    await w.methods['mcp.authorize.finish']({url: s.agree((await w.methods['mcp.authorize.start']()).url)});
    return 0;
  }});
  await w.shell.go('auth');
  await w.focus('type'); await w.key('enter'); await w.key('end'); await w.key('enter');
  await w.focus('signIn'); await w.key('enter');
  await w.until(/Save the changes first/);
  assert.equal(runs, 0);
  await w.save();
  assert.match(await w.frame(), /Not signed in/);
  await w.focus('signIn'); await w.key('enter');
  await w.until(/did not finish/);
  await w.focus('signIn'); await w.key('enter');
  await w.until(/Signed in since/);
  await w.focus('signOut'); await w.key('enter');
  await w.until(/Sign out of the server\?/);
  await w.key('enter');
  await w.until(/Not signed in/);
  assert.equal(w.store.oauth, null);
});

test('an HTTP server needs the network: the form says so before anything is saved', async t => {
  const access = {network: false, http: false}, w = await world(t, {access, online: () => false});
  const missing = /no network permission[^]*\{"network": true\}[^]*restart/;
  assert.match(await w.frame(), missing);
  await w.shell.go('auth');
  assert.match(await w.frame(), missing);
  // The permission may come while the form is open; the running APP gets the network only with a restart.
  await w.shell.go('connection');
  await w.focus('url'); await w.type(url);
  access.network = true;
  await w.until(/restart the APP/i);
  assert.doesNotMatch(await w.frame(), /no network permission/);
  assert.equal(w.shell.ui.focused().key, 'url');
  assert.match(await w.frame(), /x\.example\/mcp/);
  await w.save(/Saved\. The APP has no network/);
  // A program may do without.
  access.network = false;
  await w.until(/no network permission/);
  await w.focus('transport'); await w.key('enter'); await w.key('down'); await w.key('enter');
  assert.doesNotMatch(await w.frame(), /no network permission/);
});

test('the address for redirect: app says what it needs, and a client secret can be taken away', async t => {
  const auth = {type: 'oauth', redirect: 'app', clientId: 'id', clientSecret: {secret: 'CS'}};
  const access = {network: true, http: false}, w = await world(t, {config: {transport: 'http', url, auth}, secrets: {CS: SECRET}, access});
  await w.shell.go('auth');
  assert.match(await w.frame(), /needs the permission \{"http": true\}, or a redirect address/);
  access.http = true;
  await w.until(/no public addresses for APPs/);
  access.url = 'https://app.example/';
  await w.until(/returns to https:\/\/app\.example\/oauth\/callback/);
  assert.doesNotMatch(await w.frame(), /\$\.app\.http\.get/);
  await w.focus('clientSecret:remove'); await w.key('enter');
  await w.save();
  assert.deepEqual(w.store.config.auth, {type: 'oauth', redirect: 'app', clientId: 'id'});
});

const allowed = async w => (await w.methods['mcp.tools']({}, {signal: new AbortController().signal})).tools.map(t => t.name);

const marked = async (t, tools) => { const s = await httpServer(t, 'legacy', {marks: true}); return world(t, {size: {width: 120, height: 60}, config: {transport: 'http', url: s.url, ...(tools ? {tools} : {})}}); };
const choose = async (w, steps) => { await w.focus('mode'); await w.key('enter'); await w.key('home'); for (let i = 0; i < steps; i++) await w.key('down'); return w.key('enter'); };
const ALL = 0, READ_ONLY = 1, BY_HAND = 2;

test('all tools are allowed and shown with their marks, and nothing can be ticked', async t => {
  const w = await marked(t);
  await w.shell.go('tools');
  const f = await w.until(/\[✓\] list_notes/);
  assert.match(f, /\[✓\] list_notes  read-only\s*\n.*The list_notes tool/);
  assert.match(f, /\[✓\] drop_notes  destructive/);
  assert.match(f, /\[✓\] get_echo  *[│█▄▀]?\s*\n/);
  assert.match(f, /All 11 tools are allowed/);
  assert.doesNotMatch(f, /Unselect all/);
  assert.match(await w.click('] get_secret'), /\[✓\] get_secret/);
  assert.ok(!w.shell.ui.ring.some(e => e.key.startsWith('tool:')));
  await w.shell.go('status');
  assert.equal(w.store.config.tools, undefined);
});

test('only read-only tools', async t => {
  const w = await marked(t);
  await w.shell.go('tools');
  await w.until(/\[✓\] list_notes/);
  const f = await choose(w, READ_ONLY);
  assert.match(f, /3 of 11 tools are allowed/);
  assert.match(f, /\[✓\] list_notes/); assert.match(f, /\[ \] drop_notes/); assert.match(f, /\[ \] get_echo/);
  await w.save();
  assert.deepEqual(w.store.config.tools, {readOnly: true});
  assert.deepEqual((await allowed(w)).sort(), ['list_notes', 'turn', 'turning']);
  await choose(w, ALL); await w.save();
  assert.equal(w.store.config.tools, undefined);
});

test('a server without marks has no read-only tools, and the form says so', async t => {
  const s = await httpServer(t, 'legacy'), w = await world(t, {config: {transport: 'http', url: s.url}});
  await w.shell.go('tools');
  await w.until(/\[✓\] get_echo/);
  assert.match(await choose(w, READ_ONLY), /marks no tool as read-only/);
});

test('tools are chosen by hand, starting from what was allowed', async t => {
  const w = await marked(t, {readOnly: true});
  await w.shell.go('tools');
  await w.until(/\[✓\] list_notes/);
  assert.match(await choose(w, BY_HAND), /3 of 11 tools are allowed/);
  await w.click('] list_notes');
  await w.click('] get_echo');
  assert.match(await w.frame(), /3 of 11 tools are allowed/);
  await w.save();
  assert.deepEqual([...w.store.config.tools.allow].sort(), ['get_echo', 'turn', 'turning']);
  assert.deepEqual((await allowed(w)).sort(), ['get_echo', 'turn', 'turning']);
  assert.match(await w.click('Unselect all'), /No tools are allowed/);
  assert.match(await w.click('Select all'), /11 of 11 tools are allowed/);
  assert.match(await w.click('Select read-only'), /3 of 11 tools are allowed/);
  // Another choice does not forget what was ticked.
  await w.click('] list_notes');
  await choose(w, ALL);
  assert.match(await choose(w, BY_HAND), /\[ \] list_notes/);
});

test('ticking tools does not move the list', async t => {
  const w = await marked(t, {allow: ['fail']});
  await w.resize(100, 26);
  await w.shell.go('tools');
  await w.until(/Find/);
  for (let i = 0; i < 40 && !/\] fail/.test(await w.frame()); i++) await w.wheel('Tools of the server', 'down', 1).catch(() => w.wheel('] ', 'down', 1));
  const {y} = await w.at('] fail'), top = w.shell.ui.scroll.scrollTop;
  assert.ok(top > 0);
  for (const pattern of [/\[ \] fail/, /\[✓\] fail/, /\[ \] fail/]) {
    assert.match(await w.click('] fail'), pattern);
    assert.equal((await w.at('] fail')).y, y);
    assert.equal(w.shell.ui.scroll.scrollTop, top);
  }
});

test('a search narrows the list and what the buttons change', async t => {
  const w = await marked(t, {allow: ['fail']});
  await w.shell.go('tools');
  await w.until(/\[✓\] fail/);
  await w.focus('find');
  const f = await w.type('NOTES');
  assert.match(f, /list_notes/); assert.match(f, /drop_notes/); assert.doesNotMatch(f, /get_echo|\] fail/);
  assert.match(f, /1 of 11 tools are allowed · 2 shown/);
  assert.equal(w.shell.ui.focused().key, 'find');
  assert.match(await w.click('Select all'), /3 of 11 tools are allowed/);
  await w.save();
  assert.deepEqual([...w.store.config.tools.allow].sort(), ['drop_notes', 'fail', 'list_notes']);
  await w.fill('find', 'nothing like it');
  assert.match(await w.frame(), /No tool matches/);
});

test('a chosen tool that the server no longer has is named and kept', async t => {
  const w = await marked(t, {allow: ['fail', 'gone']});
  await w.shell.go('tools');
  await w.until(/The server does not list: gone/);
  await w.click('] get_echo');
  await w.save();
  assert.deepEqual([...w.store.config.tools.allow].sort(), ['fail', 'get_echo', 'gone']);
  await w.click('Unselect all');
  await w.save();
  assert.deepEqual(w.store.config.tools, {allow: []});
});

test('rules that the form cannot edit are shown and kept until another choice', async t => {
  const rules = {allow: ['get_*'], deny: ['get_secret']}, w = await marked(t, rules);
  await w.shell.go('tools');
  const f = await w.until(/\[✓\] get_echo/);
  assert.match(f, /Rules from the configuration/); assert.match(f, /Allowed: get_\*/); assert.match(f, /Denied: get_secret/);
  assert.match(f, /\[ \] get_secret/);
  await w.shell.go('connection'); await w.fill('description', 'x'); await w.save();
  assert.deepEqual(w.store.config.tools, rules);
  await w.shell.go('tools');
  await choose(w, BY_HAND);
  await w.save();
  assert.deepEqual(w.store.config.tools, {allow: ['get_echo']});
  assert.doesNotMatch(await w.frame(), /Rules from the configuration/);
});

test('tools cannot be chosen by hand from a list that was never read', async t => {
  const w = await world(t, {config: {transport: 'http', url: 'http://127.0.0.1:9/mcp'}});
  await w.shell.go('tools');
  await w.until(/The list could not be read/);
  await choose(w, BY_HAND);
  await w.save(/list of the server has not been read/);
  assert.equal(w.store.config.tools, undefined);
  await choose(w, READ_ONLY);
  await w.save();
  assert.deepEqual(w.store.config.tools, {readOnly: true});
});

test('long descriptions of tools stand below the names and stay in place', async t => {
  const tools = Array.from({length: 60}, (_, i) => ({name: `tool_${i}`, description: `**Purpose:** ${'many words of a long description '.repeat(19)}\n\nNOT SHOWN`, allowed: true}));
  const w = await world(t, {config: {transport: 'http', url}, wrap: real => async (name, input) => (name === 'mcp.tools' ? {tools} : real(name, input))});
  await w.shell.go('tools');
  await w.until(/tool_1/);
  await w.wheel('Purpose', 'down', 9);
  await w.resize(90, 40);
  const f = await w.wheel('Purpose', 'down', 3), lines = f.split('\n'), at = lines.flatMap((l, i) => (l.includes('[✓]') ? [i] : [])).slice(0, -1);
  assert.ok(at.length > 4, f);
  for (const i of at) { assert.match(lines[i], /\[✓\] tool_\d+ /, f); assert.match(lines[i + 1], /Purpose: many words/, f); assert.match(lines[i + 3], /…/, f); assert.match(lines[i + 4], /\[✓\]/, f); }
  assert.doesNotMatch(f, /NOT SHOWN/);
});

test('200 tools scroll with the focus and answer quickly', async t => {
  const tools = Array.from({length: 200}, (_, i) => ({name: `tool_${i}`, description: `Does\nthe \x1b[31mthing ${i}`, allowed: true}));
  const w = await world(t, {config: {transport: 'http', url, tools: {allow: tools.map(t => t.name)}}, wrap: real => async (name, input) => (name === 'mcp.tools' ? {tools} : real(name, input))});
  await w.shell.go('tools');
  await w.until(/tool_1 /);
  await w.focus('tool:tool_150');
  assert.match(await w.frame(), /\[✓\] tool_150 *[│█▄▀]?\s*\n.*Does the .*thing 150/);
  let since = performance.now();
  await w.key('space');
  assert.match(await w.frame(), /\[ \] tool_150/);
  assert.ok(performance.now() - since < 1000);
  await w.focus('find');
  since = performance.now();
  assert.match(await w.type('thing 19'), /199 of 200 tools are allowed · 11 shown/);
  assert.ok(performance.now() - since < 4000, `${performance.now() - since} ms for 8 letters`);
});

for (const [choice, keys, check] of [
  ['Load theirs', ['enter'], w => { assert.equal(w.store.config.description, 'theirs'); assert.equal(w.shell.ui.ring.find(e => e.key === 'description').el.plainText, 'theirs'); }],
  ['Overwrite', ['tab', 'enter'], w => { assert.equal(w.store.config.description, 'mine'); assert.equal(w.store.secret('T'), 'theirs-too'); }],
  ['Esc', ['escape'], w => { assert.equal(w.store.config.description, 'theirs'); assert.equal(w.shell.ui.ring.find(e => e.key === 'description').el.plainText, 'mine'); }],
]) test(`somebody else changed the configuration: ${choice}`, async t => {
  const w = await world(t, {config: bearer, secrets: {T: SECRET}});
  await w.fill('description', 'mine');
  await w.store.setConfig({config: {...bearer, description: 'theirs'}, secrets: {T: 'theirs-too'}});
  await w.save(/The configuration was changed elsewhere/);
  assert.equal(w.store.config.description, 'theirs');
  for (const k of keys) await w.key(k);
  await w.until({'Load theirs': /Loaded the other version/, Overwrite: /Saved\./, Esc: /Not saved/}[choice]);
  check(w);
  assert.match(await w.frame(), choice === 'Esc' ? /● unsaved/ : /✓ saved/);
});

test('saving says how many connections it closed', async t => {
  const w = await world(t, {config: bearer, secrets: {T: SECRET}, wrap: real => async (name, input) => ({...await real(name, input), ...(name === 'mcp.status' ? {uses: 2} : {})})});
  await w.fill('description', 'x');
  await w.save(/Saved\. 2 open connections were closed; agents reconnect\./);
});

test('the status page tests what is saved', async t => {
  const s = await httpServer(t, 'legacy'), w = await world(t, {config: {transport: 'http', url: s.url}});
  await w.shell.go('status');
  assert.match(await w.frame(), /"methods": "mcp\.use"/);
  await w.focus('test'); await w.key('enter');
  await w.until(/upstream 1\.2\.3.*7 tools/);
  s.http.closeAllConnections(); s.http.close();
  await w.focus('test'); await w.key('enter');
  await w.until(/Cannot connect to the MCP server/);
  await w.shell.go('connection'); await w.fill('description', 'x');
  await w.shell.go('status'); await w.focus('test'); await w.key('enter');
  await w.until(/Save the changes first/);
});

test('an APP that restarts leaves the form as it is', async t => {
  let away = false;
  const w = await world(t, {config: bearer, secrets: {T: SECRET}, wrap: real => async (...a) => { if (away) throw Object.assign(new Error('The APP is restarting'), {code: 'pappai.handler_unavailable'}); return real(...a); }});
  away = true;
  await w.fill('description', 'kept');
  assert.match(await w.save(/The APP is restarting/), /kept/);
  away = false;
  await w.save();
  assert.equal(w.store.config.description, 'kept');
});

test('a long variable and one with a line break are edited whole', async t => {
  const env = {LONG: 'v'.repeat(1500), LINES: 'one\ntwo', PATTERN: '\\n\\d'};
  const w = await world(t, {config: {transport: 'stdio', command: 'x', env, description: 'a\nb'}});
  for (const key of ['env:0:value', 'env:1:value', 'env:2:value', 'description']) { await w.focus(key); await w.key('end'); await w.type('!'); }
  await w.save();
  assert.deepEqual(w.store.config.env, {LONG: env.LONG + '!', LINES: 'one\ntwo!', PATTERN: '\\n\\d!'});
  assert.match(w.store.config.description, /^a!?\nb!?$/);
});

test('Overwrite that fails leaves their version as the saved one, and tells of the secrets', async t => {
  const w = await world(t, {config: bearer, secrets: {T: SECRET}});
  await w.fill('url', 'http://bad.example');
  await w.store.setConfig({config: {...bearer, description: 'theirs'}, secrets: {T: 'theirs-too'}});
  await w.save(/changed elsewhere/);
  await w.key('tab'); await w.key('enter');
  await w.until(/expected an https URL/);
  assert.match(await w.frame(), /● unsaved/);
  await w.fill('url', url);
  await w.save(/Saved\. The secrets keep the values set elsewhere: T\./);
  await w.fill('description', 'x');
  await w.store.setConfig({config: {...bearer, description: 'again'}});
  await w.save(/changed elsewhere/); await w.key('tab'); await w.key('enter'); await w.until(/set elsewhere: T/);
  await w.fill('url', 'http://bad.example');
  await w.store.setConfig({config: {...bearer, description: 'last'}});
  await w.save(/changed elsewhere/); await w.key('tab'); await w.key('enter'); await w.until(/expected an https URL/);
  await w.click('Discard');
  assert.match(await w.frame(), /last/);
});

test('a save is a save even if the state cannot be read after it', async t => {
  let away = false;
  const w = await world(t, {config: bearer, secrets: {T: SECRET}, wrap: real => async (name, input) => {
    if (away) throw new Error('gone');
    const r = await real(name, input);
    if (name === 'mcp.config.set') away = true;
    return r;
  }});
  await w.fill('description', 'x');
  assert.match(await w.save(/Saved\./), /✓ saved/);
  away = false;
  await w.fill('description', 'y');
  await w.save();
  assert.equal(w.store.config.description, 'y');
});

test('a slow test shows its result on the page as it is then, and only for its configuration', async t => {
  let release;
  const w = await world(t, {config: bearer, secrets: {T: SECRET}, wrap: real => async (name, input) => (name === 'mcp.test' ? new Promise(r => { release = () => r({ok: true, serverInfo: {name: 'SRV', version: '1'}, ms: 5, tools: 3}); }) : real(name, input))});
  await w.shell.go('status', 'test'); await w.key('enter');
  await w.resize(90, 30); await w.shell.go('connection'); await w.shell.go('status');
  release();
  await w.until(/SRV 1 answered/);
  await w.focus('test'); await w.key('enter');
  await w.shell.go('connection'); await w.fill('url', 'https://other.example/mcp'); await w.save();
  release();
  await w.shell.go('status');
  assert.doesNotMatch(await w.frame(), /SRV 1 answered/);
});

test('a slow sign-out does not take the focus from another page', async t => {
  const s = await oauthServer(t); let release;
  const w = await world(t, {config: {transport: 'http', url: s.url, auth: {type: 'oauth'}}, wrap: real => async (name, input) => { if (name === 'mcp.logout') await new Promise(r => { release = r; }); return real(name, input); }});
  await w.methods['mcp.authorize.finish']({url: s.agree((await w.methods['mcp.authorize.start']()).url)});
  await w.shell.go('status', 'reread'); await w.key('enter'); await w.until(/ready/);
  await w.shell.go('auth', 'signOut'); await w.key('enter'); await w.key('enter');
  await w.shell.go('connection', 'description'); await w.type('ab');
  release();
  await w.until(/Signed out/);
  assert.equal(w.shell.ui.focused().key, 'description');
});

test('the tools stand before Discard and Save for the Tab key', async t => {
  const s = await httpServer(t, 'legacy'), w = await world(t, {config: {transport: 'http', url: s.url, tools: {allow: ['fail']}}});
  await w.shell.go('tools'); await w.until(/\[✓\] fail/);
  await w.focus('mode');
  for (const key of ['selectAll', 'unselectAll', 'selectReadOnly']) { await w.key('tab'); assert.equal(w.shell.ui.focused().key, key); }
  await w.key('tab');
  assert.match(w.shell.ui.focused().key, /^tool:/);
});

test('the access page: ways, questions with their warning, and limits', async t => {
  const w = await world(t, {config: {transport: 'http', url}, size: {width: 110, height: 60}});
  await w.shell.go('access');
  assert.doesNotMatch(await w.frame(), /answer for you/);
  await w.focus('forms'); await w.key(' ');
  await w.until(/The agent can answer for you/);
  await w.fill('timeoutMinutes', '5000');
  await w.save(/from 1 to 1440/);
  await w.fill('timeoutMinutes', '45');
  await w.save();
  assert.deepEqual(w.store.config, {transport: 'http', url, auth: {type: 'none'}, questions: {forms: true}, timeoutMinutes: 45});
  await w.shell.go('status');
  assert.match(await w.frame(), /"tools\.\*\*"/);
});
