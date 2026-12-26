// The pages of the setup application. A page reads the draft and writes to it; the shell builds it again when it must.
import { needsSignIn } from './app.mjs';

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
const LINES = 'One per line. \\n is a line break inside, "" an empty one.';
const when = iso => new Date(iso).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

export const pages = app => [
  {id: 'connection', title: 'Connection', hint: 'Where the server is', render: (ui, page) => connection(app, ui, page)},
  {id: 'auth', title: 'Sign-in', hint: 'How the APP signs in', render: (ui, page) => signIn(app, ui, page), badge: () => (needsSignIn(app.status, app.stored.config) ? 'warn' : null)},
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

function connection(app, ui, page) {
  const d = app.draft, server = ui.section(page, 'Server');
  ui.dropdown(server, {key: 'transport', label: 'Transport', value: d.transport, options: TRANSPORTS, onChange: v => { d.transport = v; app.shell.refresh('transport'); }});
  if (d.transport === 'http') {
    ui.input(server, {key: 'url', label: 'URL', value: d.url, placeholder: 'https://mcp.example.com/mcp', hint: 'https, or http on localhost', onInput: v => { d.url = v.trim(); }});
  } else {
    ui.input(server, {key: 'command', label: 'Command', value: d.command, placeholder: 'node', hint: 'It sees the files and the network of this APP and is trusted like the APP itself', onInput: v => { d.command = v; }});
    ui.textarea(server, {key: 'args', label: 'Arguments', value: d.args, hint: LINES, onInput: v => { d.args = v; }});
    ui.input(server, {key: 'cwd', label: 'Working directory', value: d.cwd, placeholder: '/workspace', hint: 'An absolute path; may stay empty', onInput: v => { d.cwd = v; }});
    const env = ui.section(page, 'Environment', 'Values marked as secret are stored apart and never shown again.');
    rows(app, ui, env, {list: d.env, prefix: 'env', labels: ['Name', 'Value'], add: '+ Add variable', value: (line, row, i, label) => {
      const key = `env:${i}:value`;
      if (row.isSecret) secret(ui, line, row, {key, label, minWidth: 18, grow: 2});
      else ui.input(line, {key, label, value: row.value, minWidth: 18, grow: 2, onInput: v => { row.value = v; }});
      const box = ui.box(line, {flexShrink: 0, paddingTop: i ? 1 : 2});
      // What was typed as a secret must not become readable.
      ui.checkbox(box, {key: `env:${i}:secret`, label: 'Secret', value: !!row.isSecret, onChange: on => { row.isSecret = on; if (!on) row.value = ''; app.shell.refresh(); }});
    }});
  }
  const about = ui.section(page, 'About');
  ui.input(about, {key: 'description', label: 'Description', value: d.description, hint: 'What the server is for', onInput: v => { d.description = v; }});
}

function signIn(app, ui, page) {
  const d = app.draft, {shell} = app, type = d.auth[d.transport], status = app.status, stored = app.stored.config?.auth.type;
  if (stored === 'oauth' && type === 'oauth') {
    if (status.signedInAt && status.auth !== 'expired') ui.callout(page, 'ok', `Signed in since ${when(status.signedInAt)}${status.account ? ` as ${status.account}` : ''}${status.expiresAt ? `, until ${when(status.expiresAt)}` : ''}`);
    else ui.callout(page, 'warn', status.auth === 'expired' ? 'The sign-in has expired' : 'Not signed in');
  }
  const method = ui.section(page, 'Method');
  ui.dropdown(method, {key: 'type', label: 'The server wants', value: type, options: SIGN_INS[d.transport], onChange: v => { d.auth[d.transport] = v; shell.refresh('type'); }});
  if (type === 'bearer') secret(ui, method, d.token, {key: 'token', label: 'Token'});
  if (type === 'headers') rows(app, ui, method, {list: d.headers, prefix: 'header', labels: ['Header', 'Value'], add: '+ Add header',
    value: (line, row, i, label) => secret(ui, line, row, {key: `header:${i}:value`, label, minWidth: 18, grow: 2})});
  if (type === 'oauth') {
    ui.dropdown(method, {key: 'redirect', label: 'After the browser', value: d.oauth.redirect, options: REDIRECTS, onChange: v => { d.oauth.redirect = v; shell.refresh('redirect'); }});
    if (d.oauth.redirect === 'app') ui.callout(method, 'info', 'The APP needs the http permission and this rule, or a redirect address below:\n{"node": ".", "methods": "$.app.http.get"}');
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
    shell.refresh('signIn');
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
