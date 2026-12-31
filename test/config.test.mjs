import assert from 'node:assert/strict';
import test from 'node:test';
import { methodOptions, secretNames, validateConfig } from '../src/config.mjs';

const http = {transport: 'http', url: 'https://mcp.example.com/mcp'};
const stdio = {transport: 'stdio', command: '/usr/bin/server'};
const bad = (config, path) => assert.throws(() => validateConfig(config), e => { assert.equal(e.code, 'invalid_config'); assert.equal(e.data.path, path, e.message); return true; }, JSON.stringify(config));

test('every kind of auth is accepted and names its secrets', () => {
  const cases = [
    [{...http}, []],
    [{...http, auth: {type: 'bearer', secret: 'TOKEN'}}, ['TOKEN']],
    [{...http, auth: {type: 'headers', headers: {'X-Api-Key': {secret: 'KEY'}, 'X-Org': {secret: 'ORG'}}}}, ['KEY', 'ORG']],
    [{...http, auth: {type: 'oauth', redirect: 'paste'}}, []],
    [{...http, auth: {type: 'oauth', redirect: 'app', scopes: ['a', 'b'], clientId: 'id', clientSecret: {secret: 'CS'}, redirectUri: 'https://x.example/oauth/callback'}}, ['CS']],
    [{...stdio, args: ['--x'], cwd: '/workspace', env: {HOME: '/home', KEY: {secret: 'KEY'}}, auth: {type: 'command', login: {command: '/usr/bin/login', args: ['-v']}}}, ['KEY']],
  ];
  for (const [config, names] of cases) assert.deepEqual(secretNames(validateConfig(config)), names);
  assert.deepEqual(validateConfig(http).auth, {type: 'none'});
  assert.equal(validateConfig({...http, auth: {type: 'oauth'}}).auth.redirect, 'paste');
  for (const host of ['localhost:1', '127.0.0.1', '[::1]:8080']) assert.ok(validateConfig({...http, url: `http://${host}/mcp`}));
});

test('how the methods work: fields, defaults and errors', () => {
  const http = {transport: 'http', url: 'https://x.example/mcp'};
  assert.deepEqual(methodOptions(validateConfig(http)), {use: true, methods: true, timeoutMs: 1_800_000, idleMs: 300_000, connections: 16, questions: {links: true, forms: false}});
  assert.equal(methodOptions({transport: 'stdio'}).idleMs, 1_800_000);
  assert.deepEqual(methodOptions(validateConfig({...http, expose: 'methods', timeoutMinutes: 1, idleMinutes: 2, connections: 3, questions: {forms: true}})), {use: false, methods: true, timeoutMs: 60_000, idleMs: 120_000, connections: 3, questions: {links: true, forms: true}});
  for (const [more, path] of [[{expose: 'all'}, '/expose'], [{timeoutMinutes: 0}, '/timeoutMinutes'], [{timeoutMinutes: 1441}, '/timeoutMinutes'], [{idleMinutes: 1.5}, '/idleMinutes'], [{connections: 257}, '/connections'], [{connections: '4'}, '/connections'],
    [{questions: {forms: 'yes'}}, '/questions/forms'], [{questions: {other: true}}, '/questions/other']]) assert.throws(() => validateConfig({...http, ...more}), e => e.data.path === path, path);
});

test('a wrong field is named by its path', () => {
  bad(null, '');
  bad({transport: 'ws'}, '/transport');
  bad({...http, network: false}, '/network');
  bad({...http, url: 'http://example.com'}, '/url');
  bad({...http, url: 'https://user:pass@example.com'}, '/url');
  bad({...http, url: 'nope'}, '/url');
  bad({...http, command: 'x'}, '/command');
  bad({transport: 'stdio'}, '/command');
  bad({...stdio, url: http.url}, '/url');
  bad({...stdio, args: [1]}, '/args/0');
  bad({...stdio, cwd: 'relative'}, '/cwd');
  bad({...stdio, env: {'A-B': 'x'}}, '/env/A-B');
  bad({...stdio, env: {A: {secret: 'no spaces'}}}, '/env/A/secret');
  bad({...stdio, auth: {type: 'oauth'}}, '/auth/type');
  bad({...http, auth: {type: 'command', login: {command: 'x'}}}, '/auth/type');
  bad({...http, auth: {type: 'bearer', token: 'x'}}, '/auth/token');
  bad({...http, auth: {type: 'headers', headers: {}}}, '/auth/headers');
  bad({...http, auth: {type: 'headers', headers: {'Mcp-Session-Id': {secret: 'A'}}}}, '/auth/headers/Mcp-Session-Id');
  bad({...http, auth: {type: 'oauth', clientSecret: {secret: 'A'}}}, '/auth/clientSecret');
  bad({...http, tools: {allow: 'x'}}, '/tools/allow');
  bad({...http, tools: {readOnly: 'yes'}}, '/tools/readOnly');
  assert.deepEqual(validateConfig({...http, tools: {readOnly: true}}).tools, {readOnly: true});
});
