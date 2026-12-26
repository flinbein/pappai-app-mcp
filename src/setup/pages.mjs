// The pages of the setup application. A page reads the draft and writes to it; the shell builds it again when it must.
import { theme } from '@flinbein/pappai-tui/ui';
import { toolFilter } from '../filter.mjs';
import { needsSignIn } from './app.mjs';
import { fromDraft, fromLine, fromLines, toLine, toLines } from './model.mjs';

const TRANSPORTS = [
  {name: 'HTTP', value: 'http', description: 'A server at an address'},
  {name: 'Program (stdio)', value: 'stdio', description: 'A server that runs inside this APP'},
];
const SIGN_INS = {
  http: [{name: 'No sign-in', value: 'none'}, {name: 'Bearer token', value: 'bearer'}, {name: 'Headers', value: 'headers'}, {name: 'OAuth in a browser', value: 'oauth'}],
  stdio: [{name: 'No sign-in', value: 'none'}, {name: 'Login program', value: 'command'}],
};
const REDIRECTS = [
  {name: 'Paste the address', value: 'paste', description: 'You copy it from the browser'},
  {name: 'Return to this APP', value: 'app', description: 'Nothing to copy'},
];
const MODES = [{name: 'All tools', value: 'all'}, {name: 'Only the listed', value: 'allow'}, {name: 'All except the listed', value: 'deny'}];
// Only a configuration that already has both lists shows this one.
const BOTH = {name: 'Two lists: allowed, then denied', value: 'both'};
const LINES = 'One per line. \\n is a line break inside, "" an empty one.';
// Names and texts of a server are not trusted to be one clean line.
const clean = text => text.replace(/[\0-\x1f\x7f-\x9f]+/g, ' ');
const when = iso => new Date(iso).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

export const pages = app => [
  {id: 'connection', title: 'Connection', hint: 'Where the server is', render: (ui, page) => connection(app, ui, page), badge: () => (networkProblem(app) ? 'warn' : null)},
  {id: 'auth', title: 'Sign-in', hint: 'How the APP signs in', render: (ui, page) => signIn(app, ui, page), badge: () => (needsSignIn(app.status, app.stored.config) ? 'warn' : null)},
  {id: 'tools', title: 'Tools', hint: 'What agents may use', render: (ui, page) => tools(app, ui, page)},
  {id: 'status', title: 'Status', hint: 'How it works now', render: (ui, page) => state(app, ui, page), badge: () => (app.status.lastError ? 'err' : null)},
];

// Rows of a name and a value; `extra` adds the controls between the value and the button that removes the row.
function rows(app, ui, parent, {list, prefix, labels, add, value}) {
  list.forEach((row, i) => {
    const line = ui.row(parent, {flexWrap: 'nowrap', columnGap: 1}), label = n => (i ? undefined : labels[n]);
    ui.input(line, {key: `${prefix}:${i}:name`, label: label(0), value: row.name, minWidth: 14, onInput: v => { row.name = v.trim(); }});
    value(line, row, i, label(1));
    const end = ui.box(line, {flexShrink: 0, paddingTop: i ? 0 : 1});
    ui.button(end, {key: `${prefix}:${i}:del`, label: '✕', kind: 'danger', onPress: () => {
      list.splice(i, 1);
      // The rows below move up: their errors would stand at the wrong ones.
      for (const key of [...ui.errors.keys()]) if (key.startsWith(prefix + ':')) ui.errors.delete(key);
      app.shell.refresh(list.length ? `${prefix}:${Math.max(0, i - 1)}:name` : `${prefix}:add`);
    }});
  });
  ui.button(parent, {key: `${prefix}:add`, label: add, onPress: () => { list.push({name: '', value: ''}); app.shell.refresh(`${prefix}:${list.length - 1}:name`); }});
}
const secret = (ui, parent, s, options) => ui.secret(parent, {set: s.set, value: s.value, onInput: v => { s.value = v; }, ...options});

// What an HTTP server lacks to be reached, null when nothing: the permission, or the restart after it was given.
const networkProblem = app => (app.draft.transport !== 'http' ? null
  : !app.access.network ? 'The APP has no network permission, and an HTTP server cannot be reached without it: add {"network": true} to its permissions and restart it.'
    : app.status.network === false ? 'The APP was started without the network: restart the APP to use its network permission. The form closes with it.' : null);
const network = (app, ui, page) => { const text = networkProblem(app); if (text) ui.callout(page, 'warn', text); };

function connection(app, ui, page) {
  network(app, ui, page);
  const d = app.draft, server = ui.section(page, 'Server');
  ui.dropdown(server, {key: 'transport', label: 'Transport', value: d.transport, options: TRANSPORTS, onChange: v => { d.transport = v; app.shell.refresh('transport'); }});
  if (d.transport === 'http') {
    ui.input(server, {key: 'url', label: 'URL', value: d.url, placeholder: 'https://mcp.example.com/mcp', hint: 'https, or http on localhost', onInput: v => { d.url = v.trim(); }});
  } else {
    ui.input(server, {key: 'command', label: 'Command', value: d.command, placeholder: 'node', hint: 'It sees the files and the network of this APP and is trusted like the APP itself', onInput: v => { d.command = v; }});
    ui.textarea(server, {key: 'args', label: 'Arguments', value: d.args, hint: LINES, onInput: v => { d.args = v; }});
    ui.input(server, {key: 'cwd', label: 'Working directory', value: d.cwd, placeholder: '/workspace', hint: 'An absolute path; may stay empty', onInput: v => { d.cwd = v; }});
    const env = ui.section(page, 'Environment', 'Values marked as secret are stored apart and never shown again. In the others, \\n is a line break.');
    rows(app, ui, env, {list: d.env, prefix: 'env', labels: ['Name', 'Value'], add: '+ Add variable', value: (line, row, i, label) => {
      const key = `env:${i}:value`;
      if (row.isSecret) secret(ui, line, row, {key, label, minWidth: 18, grow: 2});
      else ui.input(line, {key, label, value: toLine(row.value), minWidth: 18, grow: 2, onInput: v => { row.value = fromLine(v); }});
      const box = ui.box(line, {flexShrink: 0, paddingTop: i ? 1 : 2});
      // What was typed as a secret must not become readable.
      ui.checkbox(box, {key: `env:${i}:secret`, label: 'Secret', value: !!row.isSecret, onChange: on => { row.isSecret = on; if (!on) row.value = ''; app.shell.refresh(); }});
    }});
  }
  const about = ui.section(page, 'About');
  ui.textarea(about, {key: 'description', label: 'Description', height: 2, value: d.description, hint: 'What the server is for', onInput: v => { d.description = v; }});
}

function signIn(app, ui, page) {
  const d = app.draft, {shell} = app, type = d.auth[d.transport], status = app.status, stored = app.stored.config?.auth.type;
  if (stored === 'oauth' && type === 'oauth') {
    if (status.signedInAt && status.auth !== 'expired') ui.callout(page, 'ok', `Signed in since ${when(status.signedInAt)}${status.account ? ` as ${status.account}` : ''}${status.expiresAt ? `, until ${when(status.expiresAt)}` : ''}`);
    else ui.callout(page, 'warn', status.auth === 'expired' ? 'The sign-in has expired' : 'Not signed in');
  }
  network(app, ui, page);
  const method = ui.section(page, 'Method');
  ui.dropdown(method, {key: 'type', label: 'The server wants', value: type, options: SIGN_INS[d.transport], onChange: v => { d.auth[d.transport] = v; shell.refresh('type'); }});
  if (type === 'bearer') secret(ui, method, d.token, {key: 'token', label: 'Token'});
  if (type === 'headers') rows(app, ui, method, {list: d.headers, prefix: 'header', labels: ['Header', 'Value'], add: '+ Add header',
    value: (line, row, i, label) => secret(ui, line, row, {key: `header:${i}:value`, label, minWidth: 18, grow: 2})});
  if (type === 'oauth') {
    ui.dropdown(method, {key: 'redirect', label: 'After the browser', value: d.oauth.redirect, options: REDIRECTS, onChange: v => { d.oauth.redirect = v; shell.refresh('redirect'); }});
    if (d.oauth.redirect === 'app' && !d.oauth.redirectUri) {
      const {http, url} = app.access;
      if (url) ui.callout(method, 'info', `The browser returns to ${new URL('/oauth/callback', url)}`);
      else ui.callout(method, 'warn', http ? 'This pappai has no public addresses for APPs: enter a redirect address below.' : 'The APP needs the permission {"http": true}, or a redirect address below.');
    }
  }
  if (type === 'command') {
    ui.input(method, {key: 'login', label: 'Login command', value: d.login.command, hint: 'It runs in this APP with the environment of the server and keeps its files itself', onInput: v => { d.login.command = v; }});
    ui.textarea(method, {key: 'loginArgs', label: 'Arguments', value: d.login.args, hint: LINES, onInput: v => { d.login.args = v; }});
  }
  if (type !== 'oauth' && type !== 'command') return;

  const buttons = ui.row(page, {marginBottom: 1}), signedIn = type === 'oauth' && stored === 'oauth' && !!status.signedInAt;
  ui.button(buttons, {key: 'signIn', label: signedIn ? 'Sign in again' : 'Sign in', kind: 'primary', onPress: async () => {
    if (app.isDirty()) { shell.note('Save the changes first (Ctrl+S).', 'warn'); return; }
    await app.act('', async () => {
      const code = await app.signIn();
      app.tools = null;
      await app.readStatus();
      shell.refresh();
      const done = code === 0 && !needsSignIn(app.status, app.stored.config);
      shell.note(done ? 'Signed in.' : 'The sign-in did not finish.', done ? 'ok' : 'warn');
    });
  }});
  if (signedIn) ui.button(buttons, {key: 'signOut', label: 'Sign out', kind: 'danger', onPress: async () => {
    if (await shell.ask('Sign out of the server? Agents lose this connection until you sign in again.', [{label: 'Sign out', value: true, kind: 'danger'}, {label: 'Cancel', value: null}]) === null) return;
    const result = await app.act('Signing out…', async () => { const r = await app.call('mcp.logout'); await app.readStatus(); return r; });
    if (!result) return;
    shell.refresh(shell.page === 'auth' ? 'signIn' : undefined);
    shell.note(result.revoked ? 'Signed out.' : 'Signed out here. The server was not told: it may keep the sign-in on its side.', result.revoked ? 'ok' : 'warn');
  }});
  if (type === 'oauth') oauthClient(app, ui, page);
}

function oauthClient(app, ui, page) {
  const d = app.draft.oauth, {shell} = app;
  const more = ui.section(page, 'Client', 'Leave it empty unless the server does not register clients itself.');
  ui.input(more, {key: 'clientId', label: 'Client ID', value: d.clientId, onInput: v => { d.clientId = v.trim(); }});
  secret(ui, more, d.clientSecret, {key: 'clientSecret', label: 'Client secret', hint: 'Used only together with a client ID'});
  if (d.clientSecret.secretName) ui.button(more, {key: 'clientSecret:remove', label: 'Remove the stored secret', kind: 'danger', marginBottom: 1, onPress: () => { d.clientSecret = {value: ''}; shell.refresh('clientSecret'); }});
  ui.input(more, {key: 'redirectUri', label: 'Redirect address', value: d.redirectUri, hint: 'Must lead to /oauth/callback of this APP', onInput: v => { d.redirectUri = v.trim(); }});
  ui.textarea(more, {key: 'scopes', label: 'Scopes', value: d.scopes, height: 3, hint: 'One per line; empty asks for what the server suggests', onInput: v => { d.scopes = v; }});
}

function tools(app, ui, page) {
  const d = app.draft.tools, {shell} = app;
  const rules = ui.section(page, 'Rules', 'They hold for every agent. A profile can narrow them further.');
  ui.dropdown(rules, {key: 'mode', label: 'Allowed', value: d.mode, options: d.mode === 'both' ? [...MODES, BOTH] : MODES, onChange: v => { d.mode = v; shell.refresh('mode'); }});
  const uses = {allow: ['allow', 'both'].includes(d.mode), deny: ['deny', 'both'].includes(d.mode)};
  const hint = 'One name per line; * stands for any characters';
  let boxes = [], count, nothing;
  const paint = () => {
    const allows = toolFilter(fromDraft(app.draft).config.tools);
    for (const {name, box} of boxes) box.set(allows(name));
    if (nothing) nothing.visible = !fromLines(d.allow).length;
    if (count) count.content = `${boxes.filter(b => allows(b.name)).length} of ${boxes.length} tools are allowed`;
  };
  if (uses.allow) ui.textarea(rules, {key: 'allow', label: 'Allowed tools', value: d.allow, hint, onInput: v => { d.allow = v; paint(); }});
  if (uses.allow) nothing = ui.callout(rules, 'warn', 'No tools are allowed while this list is empty.');
  if (uses.deny) ui.textarea(rules, {key: 'deny', label: 'Denied tools', value: d.deny, hint, onInput: v => { d.deny = v; paint(); }});

  function toggle(name, on) {
    const before = {...d};
    const change = (list, fn) => { d[list] = toLines(fn(fromLines(d[list]))); };
    const add = list => change(list, l => [...l, name]), remove = list => change(list, l => l.filter(n => n !== name));
    const allows = () => toolFilter(fromDraft(app.draft).config.tools)(name);
    if (d.mode === 'all') { d.mode = 'deny'; d.deny = ''; }
    const denies = d.mode !== 'allow';
    if (on) { if (denies) remove('deny'); if (!allows() && d.mode !== 'deny') add('allow'); } else { if (d.mode !== 'deny') remove('allow'); if (allows() && denies) add('deny'); }
    if (allows() !== on) { Object.assign(d, before); shell.note(`${name} matches a pattern: change the pattern in the list above.`, 'warn'); }
    shell.refresh();
  }

  const listed = ui.box(ui.section(page, 'Tools of the server'), {flexDirection: 'column'});
  const fill = () => {
    ui.clear(listed);
    boxes = []; count = undefined;
    paint();
    const {list, error} = app.tools ?? {};
    if (!app.stored.config) ui.text(listed, 'Save the connection to see its tools.', {fg: theme.dim});
    else if (error) {
      ui.callout(listed, 'err', `The list could not be read: ${clean(error)}`);
      ui.button(listed, {key: 'reload', label: 'Try again', onPress: () => { app.tools = null; shell.refresh('mode'); }});
    } else if (!list) ui.text(listed, 'Reading the list…', {fg: theme.dim});
    else {
      count = ui.text(listed, '', {fg: theme.dim, marginBottom: 1});
      boxes = list.map(t => ({name: t.name, box: ui.checkbox(listed, {key: `tool:${t.name}`, label: clean(t.name), detail: clean(t.description ?? t.title ?? '').replaceAll('**', '').slice(0, 300), value: true, onChange: on => toggle(t.name, on)})}));
      paint();
    }
  };
  fill();
  if (!app.stored.config || app.tools?.list || app.tools?.error) return;
  app.tools ??= {};
  const mine = app.tools;
  mine.reading ??= app.call('mcp.tools', {all: true}).then(r => { mine.list = r.tools; }, e => { mine.error = e.message; });
  mine.reading.then(() => { if (!listed.isDestroyed && app.tools === mine) fill(); });
}

function state(app, ui, page) {
  const s = app.status, {shell} = app, config = app.stored.config;
  if (s.hint) ui.callout(page, 'warn', s.hint);
  if (s.lastError) ui.callout(page, 'err', clean(s.lastError.message));
  if (app.tested) ui.callout(page, app.tested.ok ? 'ok' : 'err', app.tested.text);
  const now = ui.section(page, 'Connection');
  const line = (label, value) => { const r = ui.box(now, {flexDirection: 'row', flexShrink: 0}); ui.text(r, label, {fg: theme.dim, width: 18}); ui.text(r, value, {flexShrink: 1, wrapMode: 'word'}); };
  line('Server', config ? clean(config.url ?? config.command) : 'not configured');
  line('Sign-in', {ok: 'ready', missing: 'missing', expired: 'expired', error: 'the last connection failed'}[s.auth] ?? s.auth);
  if (s.account) line('Account', clean(s.account));
  line('Open connections', String(s.uses));
  const buttons = ui.row(page, {marginBottom: 1});
  ui.button(buttons, {key: 'test', label: 'Test', kind: 'primary', onPress: async () => {
    if (app.isDirty()) { shell.note('Save the changes first (Ctrl+S).', 'warn'); return; }
    await app.act('Connecting…', async () => {
      const {stored} = app, r = await app.call('mcp.test');
      if (app.stored !== stored) return;
      const {name = 'The server', version = ''} = r.serverInfo ?? {};
      app.tested = r.ok ? {ok: true, text: clean(`${name} ${version} answered in ${r.ms} ms with ${r.tools} tools`)} : {ok: false, text: clean(r.error.message)};
      await app.readStatus();
      // The same error is not shown twice.
      if (!r.ok) app.status = {...app.status, lastError: undefined};
      if (shell.page === 'status') shell.refresh();
    });
  }});
  ui.button(buttons, {key: 'reread', label: 'Refresh', onPress: () => app.act('Reading…', async () => { await app.readStatus(); if (shell.page === 'status') shell.refresh(); })});
  const rule = ui.section(page, 'Give it to agents', 'Add this rule to the profile of the agents. The agent itself needs no rule.');
  ui.text(rule, JSON.stringify({node: app.id, methods: 'mcp.use'}).replace(/":"/g, '": "').replace(/","/g, '", "'), {wrapMode: 'char'});
}
