// Runs inside the controller's test image (see run.sh): the packages as installed, in the real sandbox.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import nodeTest, { before } from 'node:test';
import { listenAdminSocket } from '../src/admin-socket.ts';
import { appWorld, method } from './apps-helpers.ts';
// @ts-ignore: the test servers come with the package
import { httpServer } from '/opt/pkgs/servers/mcp.mjs';

// run.sh gives every container its part of the tests.
const [part, parts] = (process.env.SHARD ?? '1/1').split('/').map(Number);
let index = 0;
const test = (name, fn) => { if (index++ % parts === part - 1) nodeTest(name, fn); };

const PKGS = '/workspace/pkgs';
before(() => cpSync('/opt/pkgs', PKGS, {recursive: true}));
const FILTER = {allow: ['get_*'], deny: ['get_secret']};
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function world(t, permissions = []) {
  const w = appWorld();
  t.after(() => w.stopAll());
  // Where the CLI looks for it, that of the setup program included.
  const socket = '/run/pappai-admin/rpc.sock';
  mkdirSync('/run/pappai-admin', {recursive: true});
  const server = await listenAdminSocket(socket, w.ctx);
  t.after(() => server.close());
  const code = {code: {origin: '~', key: 'workspace', path: '/pkgs', access: 'R'}};
  const files = {open: [], keys: code};
  const mcp = w.ctx.tree.create('~', 'app', {name: 'mcp', permissions, files}).id;
  t.after(() => { try { w.ctx.apps.stop(mcp); } catch { /* stopped */ } });
  // The way a user installs it.
  const setup = await new Promise(resolve => execFile('pappai', ['setup', mcp, '--', 'node', `${PKGS}/node_modules/@flinbein/pappai-app-mcp/bin/setup.mjs`],
    (e, stdout, stderr) => resolve({code: e ? e.code : 0, stdout, stderr})));
  assert.deepEqual([setup.code, JSON.parse(setup.stdout.trim().split('\n').at(-1) || 'null')], [0, {configured: true}], setup.stderr);
  assert.equal((await w.owner.call(mcp, '$.lifecycle.start')).error, undefined);
  const main = await w.app({handlers: {drive: {run: {command: '/usr/local/bin/node', args: [`${PKGS}/servers/driver.mjs`, {$json: {$: 'input'}}], stdout: 'json'}, timeoutMs: 50_000}}, features: {'d.run': method('drive')}},
    {permissions: [{network: true}], files});
  const use = {node: mcp, methods: {'mcp.use': {properties: {tools: {const: FILTER}}, required: ['tools']}}};
  const user = w.ctx.tree.create('~', 'user', {name: 'profile', account: 'a', permissions: [{node: main, lease: true}, use]}).id;
  const made = await w.owner.call(`${user}/+`, '$.new.lease', {name: 'session', to: [main], rpc: [use]});
  assert.ok(made.result, JSON.stringify(made));
  const lease = made.result.id;
  const drive = async input => { const r = await w.owner.req('call', {node: main, method: 'd.run', input: {lease, node: mcp, tools: FILTER, ...input}}, 55_000); assert.ok(r?.result, JSON.stringify(r)); return r.result; };
  const own = async (name, input = {}) => { const r = await w.owner.call(mcp, name, input); assert.ok(!r.error, JSON.stringify(r.error)); return r.result; };
  return {...w, mcp, main, user, lease, drive, own};
}
const stdio = {transport: 'stdio', command: '/usr/local/bin/node', args: [`${PKGS}/servers/stdio.mjs`], env: {TOKEN: {secret: 'T'}}};

test('install, configure and use through a lease', async t => {
  const w = await world(t);
  assert.equal((await w.own('mcp.status')).configured, false);
  assert.deepEqual(await w.own('mcp.config.set', {config: stdio, secrets: {T: 'linux-s3cret'}}), {version: 1, missingSecrets: []});
  const tested = await w.own('mcp.test');
  assert.equal(tested.ok, true, JSON.stringify(tested));
  const {log, exitCode, stderr} = await w.drive({calls: [['tools/list'], ['tools/call', {name: 'get_echo', arguments: {text: 'привет'}}], ['tools/call', {name: 'get_secret'}]]});
  assert.equal(log[0].result?.instructions, 'Be nice.', JSON.stringify([log, stderr]));
  assert.deepEqual(log[1].result.tools.map(x => x.name), ['get_echo']);
  assert.equal(log[2].result.content[0].text, 'привет');
  assert.equal(log[3].error.code, -32602);
  assert.equal(exitCode, 0, stderr);
  await sleep(200);
  assert.equal((await w.own('mcp.status')).uses, 0);
  // The value stays inside the APP.
  const id = w.mcp;
  const help = await w.owner.req('help', {node: id, features: true, schema: true, doc: true});
  const manifest = await w.owner.call(id, '$.app.manifest.get');
  const ps = readdirSync('/proc').filter(d => /^\d+$/.test(d)).map(d => { try { return readFileSync(`/proc/${d}/cmdline`, 'utf8'); } catch { return ''; } }).join('\n');
  assert.ok(ps.includes('main.mjs'));
  for (const s of [JSON.stringify([help, manifest, await w.own('mcp.config.get'), await w.own('mcp.status'), log]), ps]) assert.ok(!s.includes('linux-s3cret'));
  // And survives a restart of the APP.
  await w.owner.call(id, '$.lifecycle.stop');
  await w.owner.call(id, '$.lifecycle.start');
  assert.deepEqual((await w.own('mcp.config.get')).secrets, [{name: 'T', set: true}]);
});

test('the lease reaches mcp.use with its filter and nothing else', async t => {
  const w = await world(t);
  await w.own('mcp.config.set', {config: {...stdio, env: {}}});
  for (const tools of [{allow: ['*']}, undefined]) {
    const r = await w.drive({tools});
    assert.equal(r.exitCode, 1, JSON.stringify(r));
    assert.match(r.stderr, /pappai\.permission_denied/);
  }
  const H = w.open(w.main);
  // The holder reads whose lease it is: checkLease of the kit relies on it.
  assert.equal((await H.call(w.lease, '$.node.get')).result.parentId, w.user);
  assert.deepEqual((await H.call(w.lease, '$.lease.get')).result.to, [w.main]);
  assert.equal((await H.call(w.mcp, 'mcp.status')).error.code, 'pappai.permission_denied');
  assert.ok((await H.req('as', {node: w.lease})).result);
  for (const [name, input] of [['mcp.config.get'], ['mcp.config.set', {config: {}}], ['mcp.authorize.start'], ['$.secrets.list'], ['$.app.manifest.get'], ['mcp.use', {}]])
    assert.equal((await H.call(w.mcp, name, input)).error?.code, 'pappai.permission_denied', name);
});

test('a restart of the APP in the middle of a session', async t => {
  const w = await world(t);
  await w.own('mcp.config.set', {config: {...stdio, env: {}}});
  const running = w.drive({repeatMs: 6000});
  await sleep(2500);
  await w.owner.call(w.mcp, '$.lifecycle.stop');
  await w.owner.call(w.mcp, '$.lifecycle.start');
  const {log, stderr} = await running;
  const kinds = log.slice(1).map(m => (m.error ? 'e' : 'r')).join('');
  assert.match(kinds, /^r+e?r+$/, `${kinds}\n${stderr}`);
  assert.match(stderr, /connection closed/);
});

test('the callback page is served on the socket of the APP', async t => {
  const w = await world(t);
  const path = await w.ctx.apps.httpSocket(w.mcp);
  const { request } = await import('node:http');
  for (let i = 0; i < 50 && !readdirSync(join(path, '..')).includes('http.sock'); i++) await sleep(50);
  const status = p => new Promise((resolve, reject) => request({socketPath: path, path: p}, r => { r.resume(); resolve(r.statusCode); }).on('error', reject).end());
  assert.equal(await status('/'), 404);
  assert.equal(await status('/oauth/callback?code=1&state=2'), 400);
});

test('the way through the bridge costs little', async t => {
  const s = await httpServer(t, 'legacy');
  const w = await world(t, [{network: true}]);
  await w.own('mcp.config.set', {config: {transport: 'http', url: s.url}});
  const {direct, bridge} = await w.drive({bench: 200, url: s.url});
  console.log(`tools/call, median of 200: direct ${direct.toFixed(2)} ms, through the bridge ${bridge.toFixed(2)} ms`);
  assert.ok(bridge - direct < 5, `${bridge} - ${direct}`);
});

test('signing in with a login program on a real terminal, with a line longer than 4096 characters', async t => {
  const w = await world(t);
  const login = "process.stdin.once('data', d => { console.log('LENGTH ' + String(d).trim().length + ' ' + process.env.TOKEN + ' ' + (process.env.MCP_APP_CONFIG ?? 'clean')); process.exit(0); }); console.log('READY');";
  await w.own('mcp.config.set', {config: {...stdio, auth: {type: 'command', login: {command: '/usr/local/bin/node', args: ['-e', login]}}}, secrets: {T: 'pty-value'}});
  const {code, out} = await new Promise(resolve => {
    const c = spawn('python3', ['-c', `import os, pty, sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(['sh', '-c', 'stty rows 24 cols 80; exec pappai call ${w.mcp} mcp.authorize --tty'])))`], {stdio: ['pipe', 'pipe', 'inherit']});
    let seen = '', sent = false;
    c.stdout.on('data', d => { seen += d; if (!sent && seen.includes('READY')) { sent = true; c.stdin.write('x'.repeat(6000) + '\r'); } });
    c.on('close', code => resolve({code, out: seen}));
  });
  assert.match(out, /LENGTH 6000 pty-value clean/, out.slice(-500));
  assert.match(out, /Signed in\./);
  assert.equal(code, 0);
});

// An agent: a process that works through a lease of its profile, with files and rules of that lease.
async function agent(w, methods, {folder = '/workspace/shots'} = {}) {
  mkdirSync('/workspace/shots', {recursive: true});
  const shell = await w.app({handlers: {sh: {run: {command: '/bin/sh', args: ['-c', {$: 'input.script'}], stdout: 'text', env: {L: {$: 'input.lease'}, MCP: w.mcp}}, timeoutMs: 25_000}}, features: {'x.sh': method('sh')}});
  const files = {open: [], keys: {shots: {origin: '~', key: 'workspace', path: '/shots', access: 'RW'}}};
  const rules = [{node: w.mcp, methods}];
  const user = w.ctx.tree.create('~', 'user', {name: 'agent', account: 'b', permissions: [{node: shell, lease: true}, ...rules], files}).id;
  const made = await w.owner.call(`${user}/+`, '$.new.lease', {name: 'agent', to: [shell], rpc: rules, exec: true, files: true});
  assert.ok(made.result, JSON.stringify(made));
  return async script => {
    const r = await w.owner.req('call', {node: shell, method: 'x.sh', input: {script: `${script} 2>&1; echo "[$?]"`, lease: made.result.id}}, 28_000);
    assert.equal(typeof r?.result, 'string', JSON.stringify(r));
    return r.result;
  };
}
const extra = {...stdio, args: [`${PKGS}/servers/stdio.mjs`, 'extra'], env: {}};
const untilShown = async (w, name) => { for (let i = 0; i < 200; i++) { const {result} = await w.owner.req('help', {node: w.mcp, features: true, schema: true, doc: true}); if (result?.[name]) return result; await sleep(50); } assert.fail(`no ${name}`); };
const jsonOf = text => { const [, body, code] = /^([^]*)\[(\d+)\]\s*$/.exec(text); assert.equal(code, '0', text); return JSON.parse(body); };

for (const transport of ['stdio', 'http']) test(`methods of the server through a lease: ${transport}`, async t => {
  const w = await world(t, [{network: true}]);
  const config = transport === 'stdio' ? extra : {transport: 'http', url: (await httpServer(t, 'modern', {extra: true})).url};
  await w.own('mcp.config.set', {config: {...config, questions: {forms: true}}});
  await untilShown(w, 'tools.picture');
  const run = await agent(w, {'tools.picture': true, 'tools.ask': true, 'mcp.file.get': true, 'tools.get_echo': {properties: {arguments: {properties: {text: {const: 'ok'}}, required: ['text']}}, required: ['arguments']}});
  const shot = jsonOf(await run(`pappai --as "$L" call "$MCP" tools.picture '{"out": "/workspace/shots/new"}' --write /workspace/shots`));
  assert.match(shot.content[1].path, /^\/workspace\/shots\/new\/picture-/);
  assert.equal(readFileSync(shot.content[1].path).toString('hex'), '89504e470d0a1a0a');
  const {file} = jsonOf(await run('pappai --as "$L" call "$MCP" tools.picture')).content[1];
  assert.match(await run(`pappai --as "$L" call "$MCP" mcp.file.get '{"file": "${file}"}' | od -An -tx1`), /89 50 4e 47 0d 0a 1a 0a/);
  assert.equal(jsonOf(await run(`pappai --as "$L" call "$MCP" tools.picture '{"raw": true}'`)).content[1].data, 'iVBORw0KGgo=');
  assert.match(await run(`pappai --as "$L" call "$MCP" tools.picture '{"out": "/workspace/shots"}'`), /permission_denied[^]*Lend the folder/);
  assert.equal(jsonOf(await run(`pappai --as "$L" call "$MCP" tools.get_echo '{"arguments": {"text": "ok"}}'`)).content[0].text, 'ok');
  for (const call of [`tools.get_echo '{"arguments": {"text": "no"}}'`, 'tools.count', 'mcp.status']) assert.match(await run(`pappai --as "$L" call "$MCP" ${call}`), /pappai\.permission_denied/, call);
  const id = /q_[0-9a-f]+/.exec(await run('pappai --as "$L" call "$MCP" tools.ask'))?.[0];
  assert.ok(id);
  assert.equal(jsonOf(await run(`pappai --as "$L" call "$MCP" tools.ask '{"answer": {"id": "${id}", "action": "accept", "content": {"name": "Ann"}}}'`)).content[0].text, 'accept Ann');
});

test('expose changes what the APP offers, and a restart brings the same back', async t => {
  const w = await world(t);
  const names = async () => Object.keys((await w.owner.req('help', {node: w.mcp, features: true})).result);
  const set = expose => w.own('mcp.config.set', {config: {...extra, expose}});
  await set('methods');
  await untilShown(w, 'tools.count');
  assert.ok(!(await names()).includes('mcp.use'));
  await set('use');
  for (let i = 0; i < 100 && (await names()).includes('tools.count'); i++) await sleep(50);
  const now = await names();
  assert.ok(now.includes('mcp.use') && !now.includes('mcp.file.get') && !now.some(n => /^(tools|resources|prompts)/.test(n)), now.join());
  await set('both');
  await untilShown(w, 'tools.count');
  await w.owner.call(w.mcp, '$.lifecycle.stop');
  await w.owner.call(w.mcp, '$.lifecycle.start');
  const shown = await untilShown(w, 'tools.count');
  assert.ok(shown['mcp.use'] && shown['mcp.file.get']);
});

test('the process ends when nothing happens, and the next call starts another one', async t => {
  // The same package with a minute of three seconds.
  for (const [file, from, to] of [['idle.mjs', 'idleMs = 60_000, everyMs = 5000', 'idleMs = 3000, everyMs = 500'], ['config.mjs', 'idleMs: idleMinutes * 60_000', 'idleMs: idleMinutes * 1000']]) {
    const path = `${PKGS}/node_modules/@flinbein/pappai-app-mcp/src/${file}`, was = readFileSync(path, 'utf8');
    assert.ok(was.includes(from), file);
    writeFileSync(path, was.replace(from, to));
    t.after(() => writeFileSync(path, was));
  }
  const w = await world(t);
  const processes = () => readdirSync('/proc').filter(d => /^\d+$/.test(d)).filter(d => { try { return /^\/usr\/local\/bin\/node\0[^\0]*pappai-app-mcp\/src\/main\.mjs/.test(readFileSync(`/proc/${d}/cmdline`, 'utf8')); } catch { return false; } });
  await w.own('mcp.config.set', {config: {...extra, idleMinutes: 1, env: {TOKEN: {secret: 'T'}}}, secrets: {T: 'sleepy-s3cret'}});
  await untilShown(w, 'tools.picture');
  const {file} = (await w.own('tools.picture')).content[1];
  assert.equal(processes().length, 1);
  for (let i = 0; i < 150 && processes().length; i++) await sleep(100);
  assert.equal(processes().length, 0);
  assert.ok((await untilShown(w, 'tools.picture')).tools.version);
  const run = await agent(w, {'mcp.file.get': true}), before = Date.now();
  // The file belongs to the caller before, so it is not found for this one; the answer comes from the new process all the same.
  assert.match(await run(`pappai --as "$L" call "$MCP" mcp.file.get '{"file": "${file}", "out": "/workspace/shots"}' --write /workspace/shots`), /not_found/);
  console.log(`the first call after a sleep took ${Date.now() - before} ms`);
  assert.equal(processes().length, 1);
  assert.equal((await w.own('tools.count')).content[0].text, '1');
  assert.deepEqual((await w.own('mcp.config.get')).secrets, [{name: 'T', set: true}]);
});

test('mcp.setup on a real terminal: configure, test, sign in and leave', async t => {
  const w = await world(t), SECRET = 'setup-s3cret';
  const { default: xterm } = await import('/opt/pkgs/node_modules/@xterm/headless/lib-headless/xterm-headless.js');
  const term = new xterm.Terminal({rows: 40, cols: 110, allowProposedApi: true});
  const since = performance.now(), c = spawn('python3', [`${PKGS}/servers/terminal.py`, '40', '110', 'pappai', 'call', w.mcp, 'mcp.setup', '--tty'], {stdio: ['pipe', 'pipe', 'inherit']});
  let raw = '', code;
  c.stdout.on('data', d => { raw += d.toString('latin1'); term.write(d); });
  c.on('close', x => { code = x; });
  term.onData(d => c.stdin.write(d));
  term.onBinary(d => c.stdin.write(Buffer.from(d, 'latin1')));
  t.after(() => c.kill());
  const lines = () => Array.from({length: term.rows}, (_, i) => term.buffer.active.getLine(term.buffer.active.viewportY + i)?.translateToString(true) ?? '');
  const until = async (what, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) if (what instanceof RegExp ? what.test(lines().join('\n')) : what()) return; assert.fail(`${what} did not come:\n${lines().join('\n')}\n${code}`); };
  // A mouse click the way a terminal reports it.
  const click = async (text, dx = 1, dy = 0) => {
    await until(new RegExp(text.replace(/[^\w ]/g, '\\$&')));
    const y = lines().findIndex(l => l.includes(text)), x = lines()[y].indexOf(text);
    for (const end of ['M', 'm']) c.stdin.write(`\x1b[<0;${x + dx + 1};${y + dy + 1}${end}`);
    await sleep(150);
  };
  const keys = async text => { c.stdin.write(text); await sleep(150); };

  await until(/Where the server is/);
  const first = performance.now() - since;
  // The real permissions, read by the form itself while it is open.
  await until(/no network permission/);
  await w.own('$.permissions.set', {permissions: [{network: true}]});
  await until(/started without the network/);
  console.log(`first frame of mcp.setup after ${Math.round(first)} ms`);
  assert.ok(first < 3000);
  assert.equal(term.buffer.active.type, 'alternate');
  await click('HTTP'); await click('Program (stdio)');
  await click('Command', 5, 2); await keys('/usr/local/bin/node');
  await click('Arguments', 5, 2); await keys(`${PKGS}/servers/stdio.mjs`);
  await keys('\t'); await keys('\t'); await keys('\r');
  await keys('TOKEN'); await keys('\t'); await keys('\t'); await keys(' '); await keys('\x1b[Z');
  await keys(`\x1b[200~${SECRET}\n\x1b[201~`);
  await until(/•{12}/);
  await keys('\x13');
  await until(/Saved\./);
  assert.deepEqual(await w.own('mcp.config.get'), {config: {transport: 'stdio', command: '/usr/local/bin/node', args: [`${PKGS}/servers/stdio.mjs`], env: {TOKEN: {secret: 'TOKEN'}}, auth: {type: 'none'}}, version: 1, secrets: [{name: 'TOKEN', set: true}]});
  await click('Status'); await click('Test');
  await until(/upstream 1\.2\.3 answered in \d+ ms with 7 tools/);

  // Signing in happens on the plain terminal, and the form comes back.
  await click('Sign-in'); await click('No sign-in'); await click('Login program');
  await click('Login command', 5, 2); await keys('/bin/sh');
  await keys('\t'); await keys('-c\rprintf "Code? "; read x; echo "GOT $x"');
  await keys('\x13'); await until(/Saved\./);
  await click('Sign in', 2);
  await until(/Code\?/);
  assert.equal(term.buffer.active.type, 'normal');
  await keys('abc\r');
  await until(/GOT abc[^]*Signed in\.[^]*Press Enter/);
  await keys('\r');
  await until(/How the APP signs in[^]*Signed in\./);
  assert.equal(term.buffer.active.type, 'alternate');
  // Ctrl+C in the sign-in ends only the sign-in.
  await click('Sign in', 2); await until(/Code\?/); await keys('\x03'); await until(/Press Enter/); await keys('\r');
  await until(/The sign-in did not finish/);
  // A failed sign-in shows what the program said, without the error object of the call.
  await click('Arguments', 5, 2); await keys('\x1b[B'); await keys('\x1b[F'); await keys('; echo REFUSED; exit 3'); await keys('\x13'); await until(/Saved\./);
  await click('Sign in', 2); await until(/Code\?/); await keys('abc\r');
  await until(/REFUSED[^]*Press Enter/);
  assert.doesNotMatch(lines().join('\n').split('REFUSED').at(-1), /pappai\.failed/);
  await keys('\r'); await until(/The sign-in did not finish/);

  await keys('\x03');
  await until(() => code !== undefined);
  assert.equal(code, 0);
  assert.equal(term.buffer.active.type, 'normal');
  assert.equal(term.modes.mouseTrackingMode, 'none');
  assert.equal(term.modes.bracketedPasteMode, false);
  assert.ok(!raw.includes(SECRET));
});
