import assert from 'node:assert/strict';
import test from 'node:test';
import { secretNames, validateConfig } from '../src/config.mjs';
import { fieldOf, fromDraft, fromLines, toDraft, toLines } from '../src/setup/model.mjs';

const url = 'https://x.example/mcp', http = {transport: 'http', url}, stdio = {transport: 'stdio', command: 'node'};
const configs = {
  'http, no sign-in': http,
  'every general field': {...http, description: 'What it is for', tools: {allow: ['get_*', 'a b'], deny: ['get_secret']}},
  'empty fields': {...stdio, description: '', args: [], env: {}, tools: {}},
  'access in full': {...http, expose: 'methods', timeoutMinutes: 5, idleMinutes: 7, connections: 3, questions: {links: false, forms: true}},
  'access with the defaults written out': {...stdio, expose: 'both', timeoutMinutes: 30, questions: {links: true}},
  'no questions named': {...http, questions: {}},
  'nothing allowed': {...http, tools: {allow: []}},
  'only deny': {...http, tools: {deny: ['x']}},
  'only read-only': {...http, tools: {readOnly: true}},
  'read-only and a list': {...http, tools: {readOnly: true, allow: ['a']}},
  'a list of names': {...http, tools: {allow: ['a', 'b']}},
  'bearer with a name of its own': {...http, auth: {type: 'bearer', secret: 'my-own_name'}},
  'headers': {...http, auth: {type: 'headers', headers: {'X-Key': {secret: 'K'}, 'X-Other': {secret: 'K'}}}},
  'oauth': {...http, auth: {type: 'oauth'}},
  'oauth in full': {...http, auth: {type: 'oauth', redirect: 'app', scopes: ['read', 'write all'], clientId: 'id', clientSecret: {secret: 'CS'}, redirectUri: 'https://p.example/cb'}},
  'oauth without scopes': {...http, auth: {type: 'oauth', scopes: []}},
  'arguments': {...stdio, args: ['a b', 'x\ny', '', '""', '\\""', '\\n', 'C:\\dir\\', '\\\n', '\\\\d', ' ', '\r'], cwd: '/workspace/x'},
  'environment': {...stdio, env: {A: 'plain', EMPTY: '', B: {secret: 'other'}}, auth: {type: 'command', login: {command: 'gh', args: ['auth', 'login']}}},
};

for (const [name, raw] of Object.entries(configs)) test(`the form keeps a configuration that nobody edits: ${name}`, () => {
  const config = validateConfig(raw);
  const back = fromDraft(toDraft(config, secretNames(config).map(name => ({name, set: true}))));
  assert.deepEqual(back, {config, secrets: {}, problems: []});
});

test('an empty list of denied tools is no rule', () => {
  const mode = tools => toDraft(validateConfig({...http, tools})).tools.mode;
  assert.deepEqual([{deny: []}, {deny: [], allow: ['a']}, {deny: [], readOnly: true}, {deny: ['a']}].map(mode), ['all', 'selected', 'readOnly', 'custom']);
});

test('lists are edited as lines', () => {
  assert.equal(toLines(['a b', 'x\ny', '']), 'a b\nx\\ny\n""');
  assert.deepEqual(fromLines('one\n\n two \n'), ['one', ' two ']);
  assert.deepEqual(fromLines(''), []);
});

test('secrets get names', () => {
  const d = toDraft(null, []);
  assert.deepEqual(fromDraft(d).config, {transport: 'http', url: '', auth: {type: 'none'}});
  d.url = url; d.auth.http = 'bearer'; d.token.value = 'v1';
  assert.deepEqual(fromDraft(d), {config: {...http, auth: {type: 'bearer', secret: 'TOKEN'}}, secrets: {TOKEN: 'v1'}, problems: []});
  d.auth.http = 'headers';
  d.headers = [{name: 'X-Key', value: 'a'}, {name: 'X.Key', value: 'b'}, {name: 'X_Key', value: ''}, {name: '', value: ''}];
  const {config, secrets} = fromDraft(d);
  assert.deepEqual(config.auth.headers, {'X-Key': {secret: 'X-Key'}, 'X.Key': {secret: 'X_Key'}, 'X_Key': {secret: 'X_Key_2'}});
  assert.deepEqual(secrets, {'X-Key': 'a', X_Key: 'b'});
  d.auth.http = 'oauth'; d.oauth.clientId = 'id'; d.oauth.clientSecret.value = 'cs';
  assert.deepEqual(fromDraft(d).secrets, {CLIENT_SECRET: 'cs'});
  d.oauth.clientId = '';
  assert.deepEqual(fromDraft(d).problems, [{page: 'auth', key: 'clientId', message: 'A client secret needs a client ID'}]);
  d.oauth.clientSecret.value = '';
  assert.deepEqual(fromDraft(d), {config: {...http, auth: {type: 'oauth', redirect: 'paste'}}, secrets: {}, problems: []});
});

test('a new secret never takes the name, and so the value, of a stored one', () => {
  const d = toDraft({...http, auth: {type: 'bearer', secret: 'KEY'}}, [{name: 'KEY', set: true}]);
  d.auth.http = 'headers'; d.headers = [{name: 'KEY', value: ''}];
  assert.deepEqual(fromDraft(d).config.auth.headers, {KEY: {secret: 'KEY_2'}});
});

test('a new value for a stored secret keeps its name', () => {
  const d = toDraft({...stdio, auth: {type: 'none'}, env: {A: {secret: 'mine'}}}, [{name: 'mine', set: true}]);
  assert.deepEqual([d.env[0].set, d.env[0].value], [true, '']);
  d.env[0].value = 'new'; d.env[0].name = 'RENAMED';
  assert.deepEqual(fromDraft(d), {config: {...stdio, auth: {type: 'none'}, env: {RENAMED: {secret: 'mine'}}}, secrets: {mine: 'new'}, problems: []});
});

test('switching the transport and the sign-in back loses nothing', () => {
  const config = validateConfig(configs['oauth in full']), secrets = [{name: 'CS', set: true}], d = toDraft(config, secrets);
  d.transport = 'stdio'; d.command = 'x'; d.auth.stdio = 'command'; d.login.command = 'y';
  assert.deepEqual(fromDraft(d).config, {transport: 'stdio', command: 'x', auth: {type: 'command', login: {command: 'y'}}});
  d.transport = 'http'; d.auth.http = 'none'; d.auth.http = 'oauth';
  assert.deepEqual(fromDraft(d).config, config);
});

test('rows that cannot be saved are named', () => {
  const d = toDraft({...stdio, auth: {type: 'none'}}, []);
  d.env = [{name: 'A', value: '1'}, {name: 'A', value: '2'}, {name: '', value: 'x'}, {name: '', value: '', isSecret: true}];
  assert.deepEqual(fromDraft(d).problems, [{page: 'connection', key: 'env:1:name', message: 'This name is used twice'}, {page: 'connection', key: 'env:2:name', message: 'Enter a name'}]);
});

test('a wrong field is found by its path', () => {
  const d = toDraft(null, []);
  d.env = [{name: 'X'}, {name: 'HOME'}, {name: 'A/B'}, {name: 'S', isSecret: true, secretName: 'SS'}];
  d.headers = [{name: 'Host', secretName: 'H'}];
  const at = path => { const {page, key} = fieldOf(path, d); return `${page} ${key}`; };
  assert.deepEqual(['/url', '/command', '/args/0', '/cwd', '/env/HOME', '/env/A/B', '/env/S/secret', '/description', '', '/what'].map(at),
    ['connection url', 'connection command', 'connection args', 'connection cwd', 'connection env:1:name', 'connection env:2:name', 'connection env:3:name', 'connection description', 'connection transport', 'connection transport']);
  assert.deepEqual(['/auth/type', '/auth/headers', '/auth/headers/Host', '/auth/scopes/1', '/auth/clientId', '/auth/clientSecret/secret', '/auth/redirectUri', '/auth/login/command', '/auth/login/args/1', '/auth/secret'].map(at),
    ['auth type', 'auth header:add', 'auth header:0:name', 'auth scopes', 'auth clientId', 'auth clientSecret', 'auth redirectUri', 'auth login', 'auth loginArgs', 'auth token'].map(s => s));
  assert.deepEqual(['/tools/allow/0', '/tools/deny'].map(at), ['tools mode', 'tools mode']);
  d.transport = 'stdio';
  assert.equal(at('/secrets/SS'), 'connection env:3:value');
  d.transport = 'http'; d.auth.http = 'headers';
  assert.equal(at('/secrets/H'), 'auth header:0:value');
});

test('a new value for a secret that two rows share is given to its row only', () => {
  const headers = {A: {secret: 'K'}, B: {secret: 'K'}}, d = toDraft({...http, auth: {type: 'headers', headers}}, [{name: 'K', set: true}]);
  d.headers[0].value = 'va';
  assert.deepEqual([fromDraft(d).config.auth.headers, fromDraft(d).secrets], [{A: {secret: 'A'}, B: {secret: 'K'}}, {A: 'va'}]);
  d.headers[1].value = 'vb';
  assert.deepEqual(fromDraft(d).secrets, {A: 'va', B: 'vb'});
});

test('a wrong number of the access page is named', () => {
  const draft = toDraft(validateConfig(http));
  Object.assign(draft.access, {timeoutMinutes: 'ten', idleMinutes: '0', connections: ' 4 ', forms: true});
  const {config, problems} = fromDraft(draft);
  assert.deepEqual(problems.map(p => [p.page, p.key]), [['access', 'timeoutMinutes'], ['access', 'idleMinutes']]);
  assert.deepEqual([config.connections, config.questions, config.expose], [4, {forms: true}, undefined]);
  assert.deepEqual(fieldOf('/questions/forms', draft), {page: 'access', key: 'forms'});
  assert.deepEqual(fieldOf('/connections', draft), {page: 'access', key: 'connections'});
});
