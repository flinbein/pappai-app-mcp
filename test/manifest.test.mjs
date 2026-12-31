import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { manifest } from '../src/manifest.mjs';

const root = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '');

test('the manifest names its files by absolute paths and every feature has a handler', () => {
  const m = manifest('/opt/mcp', '/usr/local/bin/node');
  for (const h of Object.values(m.handlers)) {
    assert.equal(h.run.command, '/usr/local/bin/node');
    const file = h.run.args.find(a => !a.startsWith('--'));
    assert.match(file, /^\/opt\/mcp\/src\//);
    assert.ok(existsSync(file.replace('/opt/mcp', root)), file);
  }
  for (const [name, f] of Object.entries(m.features)) if (f.type === 'method') assert.ok(m.handlers[f.handler], name);
  assert.deepEqual(m.features['mcp.use'].streams, {stdin: 'required', stdout: 'required'});
  assert.equal(m.features['mcp.use'].timeoutMs, null);
  assert.equal(m.features['mcp.config.set'].schema.input.properties.secrets.writeOnly, true);
  assert.deepEqual(Object.entries(m.features).filter(([, f]) => f.readOnly).map(([n]) => n), ['mcp.file.get', 'mcp.status', 'mcp.tools', 'mcp.config.get']);
});

test('the setup form gets no secret from the controller', () => {
  const m = manifest('/opt/mcp', '/usr/local/bin/node'), {handler, streams, timeoutMs} = m.features['mcp.setup'];
  assert.deepEqual({streams, timeoutMs}, {streams: {terminal: 'required'}, timeoutMs: null});
  assert.ok(m.handlers[handler].run.args.includes('--experimental-ffi'));
  assert.ok(!JSON.stringify(m.handlers[handler]).includes('secret.'));
  // The other terminal method does need them: it runs the login program with the environment of the server.
  assert.ok(JSON.stringify(m.handlers[m.features['mcp.authorize'].handler]).includes('secret.'));
});

test('every source file parses', async () => {
  const files = readdirSync(new URL('../src', import.meta.url), {recursive: true}).filter(f => f.endsWith('.mjs'));
  await Promise.all(files.map(f => promisify(execFile)(process.execPath, ['--check', `${root}/src/${f}`])));
});
