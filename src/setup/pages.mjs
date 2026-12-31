// The pages of the setup application. A page reads the draft and writes to it; the shell builds it again when it must.
import { theme } from '@flinbein/pappai-tui/ui';
import { isReadOnly, toolFilter } from '../filter.mjs';
import { needsSignIn } from './app.mjs';
import { fromDraft, fromLine, toLine } from './model.mjs';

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
const TOOL_MODES = [
  {name: 'All tools', value: 'all', hint: 'Also those that the server adds later'},
  {name: 'Only read-only tools', value: 'readOnly', hint: 'Those that the server marks so, also ones it adds later. They can still read private data.'},
  {name: 'Chosen by hand', value: 'selected', hint: 'A tool that the server adds later stays off'},
];
const EXPOSE = [
  {name: 'Methods and mcp.use', value: 'both', hint: 'Tools as methods of this APP, and the whole connection for agents that speak MCP themselves'},
  {name: 'Only methods', value: 'methods', hint: 'Every tool is a method, such as tools.search; agents cannot open the connection itself'},
  {name: 'Only mcp.use', value: 'use', hint: 'Agents get the whole connection; tools are not methods of this APP'},
];
// Only a configuration that has such rules shows this one.
const CUSTOM = {name: 'Rules from the configuration', value: 'custom', hint: 'The form does not edit them; another choice replaces them'};
const FEW = 10; // tools that need no search
const LINES = 'One per line. \\n is a line break inside, "" an empty one.';
// Names and texts of a server are not trusted to be one clean line.
const clean = text => text.replace(/[\0-\x1f\x7f-\x9f]+/g, ' ');
// The first paragraph: the rest is for the agent.
const describe = tool => clean((tool.description ?? tool.title ?? '').trim().split(/\n\s*\n/)[0].replaceAll('**', '')).slice(0, 1000);
const tagOf = tool => (isReadOnly(tool) ? {text: 'read-only', fg: theme.dim} : tool.annotations?.destructiveHint === true ? {text: 'destructive', fg: theme.err} : undefined);
const when = iso => new Date(iso).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

export const pages = app => [
  {id: 'connection', title: 'Connection', hint: 'Where the server is', render: (ui, page) => connection(app, ui, page), badge: () => (networkProblem(app) ? 'warn' : null)},
  {id: 'auth', title: 'Sign-in', hint: 'How the APP signs in', render: (ui, page) => signIn(app, ui, page), badge: () => (needsSignIn(app.status, app.stored.config) ? 'warn' : null)},
  {id: 'tools', title: 'Tools', hint: 'What agents may use', render: (ui, page) => tools(app, ui, page)},
  {id: 'access', title: 'Access', hint: 'How callers reach the server', render: (ui, page) => access(app, ui, page)},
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
  const d = app.draft.tools, {shell} = app, byHand = d.mode === 'selected';
  const allows = () => toolFilter(fromDraft(app.draft).config.tools);
  const names = test => app.tools.list.filter(test).map(t => t.name);
  const rules = ui.section(page, 'Rules', 'They hold for every agent. A profile can narrow them further.');
  const modes = d.mode === 'custom' ? [...TOOL_MODES, CUSTOM] : TOOL_MODES;
  ui.dropdown(rules, {key: 'mode', label: 'Allowed', value: d.mode, options: modes, hint: modes.find(m => m.value === d.mode).hint, onChange: v => {
    // The first choice by hand starts from what was allowed.
    if (v === 'selected' && app.tools?.list) d.selected ??= names(allows());
    d.mode = v;
    shell.refresh('mode');
  }});
  if (d.mode === 'custom') {
    const {readOnly, allow, deny} = d.rules;
    ui.text(rules, [readOnly && 'Read-only tools', allow && `Allowed: ${allow.join(', ') || 'none'}`, deny && `Denied: ${deny.join(', ') || 'none'}`].filter(Boolean).map(clean).join('\n'), {fg: theme.dim, wrapMode: 'word', marginBottom: 1});
  }

  const listed = ui.box(ui.section(page, 'Tools of the server'), {flexDirection: 'column', flexShrink: 0});
  const fill = () => {
    ui.clear(listed);
    const {list, error} = app.tools ?? {};
    if (!app.stored.config) ui.text(listed, 'Save the connection to see its tools.', {fg: theme.dim});
    else if (error) {
      ui.callout(listed, 'err', `The list could not be read: ${clean(error)}`);
      ui.button(listed, {key: 'reload', label: 'Try again', onPress: () => { app.tools = null; shell.refresh('mode'); }});
    } else if (!list) ui.text(listed, 'Reading the list…', {fg: theme.dim});
    else show(list);
  };

  function show(list) {
    if (byHand) d.selected ??= names(toolFilter(app.stored.config.tools));
    const gone = byHand ? d.selected.filter(name => !list.some(t => t.name === name)) : [];
    if (gone.length) ui.text(listed, clean(`The server does not list: ${gone.join(', ')}`), {fg: theme.warn, wrapMode: 'word', marginBottom: 1});
    let shown = list, boxes = [], count;
    const paint = () => {
      const allowed = allows(), n = list.filter(allowed).length;
      for (const {tool, box} of boxes) box.set(allowed(tool));
      // The warning takes the place of the count: a line that comes and goes would move the list under the mouse.
      count.fg = n ? theme.dim : theme.warn;
      count.content = (!n ? (d.mode === 'readOnly' ? 'No tools are allowed: the server marks no tool as read-only' : 'No tools are allowed') : n === list.length && !byHand ? `All ${n} tools are allowed` : `${n} of ${list.length} tools are allowed`) + (shown === list ? '' : ` · ${shown.length} shown`);
    };
    if (byHand) {
      const row = ui.row(listed, {marginBottom: 1});
      // The buttons change the tools that a search shows; the names that the server lost go with the last ones.
      const pick = (key, label, test) => ui.button(row, {key, label, onPress: () => {
        const touched = new Set(shown.map(t => t.name)), rest = d.selected.filter(name => (shown === list ? false : !touched.has(name)));
        d.selected = [...rest, ...shown.filter(test).map(t => t.name)];
        shell.refresh();
      }});
      pick('selectAll', 'Select all', () => true);
      pick('unselectAll', 'Unselect all', () => false);
      pick('selectReadOnly', 'Select read-only', isReadOnly);
    }
    if (list.length > FEW) ui.input(listed, {key: 'find', label: 'Find', value: app.find, placeholder: 'A name or a word of the description', onInput: v => { app.find = v; rows(); }});
    // Next to the list, so that a search shows it.
    count = ui.text(listed, '', {fg: theme.dim, marginBottom: 1});
    const place = ui.box(listed, {flexDirection: 'column', flexShrink: 0});
    const rows = () => {
      const find = app.find.trim().toLowerCase();
      shown = find && list.length > FEW ? list.filter(t => `${t.name}\n${describe(t)}`.toLowerCase().includes(find)) : list;
      ui.clear(place);
      boxes = shown.map(tool => ({tool, box: ui.checkbox(place, {key: `tool:${tool.name}`, label: clean(tool.name), tag: tagOf(tool), detail: describe(tool), value: true, disabled: !byHand, onChange: on => {
        d.selected = on ? [...d.selected, tool.name] : d.selected.filter(name => name !== tool.name);
        paint();
      }})}));
      if (!shown.length && list.length) ui.text(place, 'No tool matches.', {fg: theme.dim});
      paint();
    };
    rows();
  }

  fill();
  if (!app.stored.config || app.tools?.list || app.tools?.error) return;
  app.tools ??= {};
  const mine = app.tools;
  mine.reading ??= app.call('mcp.tools', {all: true}).then(r => { mine.list = r.tools; }, e => { mine.error = e.message; });
  mine.reading.then(() => { if (!listed.isDestroyed && app.tools === mine) fill(); });
}

function access(app, ui, page) {
  const d = app.draft.access, {shell} = app;
  const ways = ui.section(page, 'Ways to the server');
  ui.dropdown(ways, {key: 'expose', label: 'Offered', value: d.expose, options: EXPOSE, hint: EXPOSE.find(e => e.value === d.expose).hint, onChange: v => { d.expose = v; shell.refresh('expose'); }});
  if (d.expose === 'use') return;
  const asks = ui.section(page, 'Questions of the server', 'What the server may ask in the middle of a method. The caller gets the question and calls again with the answer.');
  ui.checkbox(asks, {key: 'links', label: 'Open an address', detail: 'For example to sign in to something', value: d.links, onChange: on => { d.links = on; }});
  ui.checkbox(asks, {key: 'forms', label: 'Fill in a form or confirm', value: d.forms, onChange: on => { d.forms = on; shell.refresh('forms'); }});
  if (d.forms) ui.callout(asks, 'warn', 'The agent can answer for you: also when the server asks to confirm something dangerous.');
  const limits = ui.section(page, 'Limits', 'Empty fields take the default.');
  const number = (key, label, placeholder, hint) => ui.input(limits, {key, label, value: d[key], placeholder, hint, onInput: v => { d[key] = v.trim(); }});
  number('timeoutMinutes', 'Longest call, minutes', '30', 'A tool that takes longer is cancelled');
  number('idleMinutes', 'Keep an unused connection, minutes', app.draft.transport === 'stdio' ? '30' : '5', 'With it goes what the server remembers of the caller');
  number('connections', 'Connections', '16', 'Most servers need one for every caller');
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
  line('Open connections', String(s.uses + (s.connections ?? 0)));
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
  const {expose = 'both'} = config ?? {};
  const show = methods => ui.text(rule, JSON.stringify({node: app.id, methods}).replaceAll('":', '": ').replaceAll('",', '", '), {wrapMode: 'char', marginBottom: 1});
  if (expose !== 'use') show(['tools.**', 'resources.**', 'prompts.**', 'mcp.file.get']);
  if (expose !== 'methods') show('mcp.use');
}
