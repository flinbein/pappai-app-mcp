// The setup application of one connection: what is stored, what is typed, and saving. It talks to the APP only through
// its methods and never gets the value of a stored secret.
import { isDeepStrictEqual } from 'node:util';
import { openShell } from '@flinbein/pappai-tui/shell';
import { NO_NETWORK, secretNames } from '../config.mjs';
import { fieldOf, fromDraft, toDraft } from './model.mjs';
import { pages } from './pages.mjs';

/**
 * @param {import('@opentui/core').CliRenderer} renderer
 * @param {object} options
 * @param {string} options.id the APP
 * @param {(method: string, input?: object) => Promise<any>} options.call calls a method of the APP
 * @param {() => Promise<number>} options.signIn signs in on the plain terminal, returns the exit code
 * @param {() => Promise<{network: boolean, http: boolean, url?: string}>} options.access the permissions and the public address of the APP
 * @param {number} [options.accessMs] how often they are read
 * @param {() => void} options.onExit
 */
export async function openSetup(renderer, {id, call, signIn, access, accessMs = 3000, onExit}) {
  // tools: {list?, error?, reading?} of the stored connection, null to read it again; tested: the last test of it;
  // find: the search in the list of tools;
  // overwrites: the draft replaces a version that somebody else saved.
  const app = {id, call, draft: null, stored: null, status: null, access: null, saved: null, tools: null, tested: null, find: '', overwrites: false};
  const snapshot = draft => JSON.stringify(fromDraft(draft));
  app.reset = () => { app.overwrites = false; app.draft = toDraft(app.stored.config, app.stored.secrets); app.saved = snapshot(app.draft); };
  app.load = async () => {
    [app.stored, app.status, app.access] = await Promise.all([call('mcp.config.get'), call('mcp.status'), access()]);
    app.tested = null;
    app.reset();
  };
  app.readStatus = async () => { app.status = await call('mcp.status'); };
  app.isDirty = () => snapshot(app.draft) !== app.saved;
  await app.load();
  const shell = app.shell = openShell(renderer, {title: ['MCP connection', 'setup'], pages: pages(app), isDirty: app.isDirty, onSave: save, onDiscard: app.reset, onExit});

  // The page shows a permission that was given meanwhile. A failed reading, as during a restart, changes nothing.
  let reading = false, away = false;
  app.signIn = async () => { away = true; try { return await signIn(); } finally { away = false; } };
  const timer = setInterval(async () => {
    if (reading || away) return;
    reading = true;
    try {
      const now = await access();
      if (!isDeepStrictEqual(now, app.access) && !away && !renderer.isDestroyed) { app.access = now; shell.refresh(); }
    } catch { /* the next one may work */ } finally { reading = false; }
  }, accessMs);
  timer.unref();
  renderer.once('destroy', () => clearInterval(timer));

  /** Runs an action of a page and tells what went wrong. */
  app.act = async (text, fn) => { try { return await shell.busy(text, fn()); } catch (e) { shell.note(e.message, 'err'); return undefined; } };

  function show({page, key}, message) {
    shell.go(page, key);
    shell.ui.setError(key, message);
    shell.ui.reveal();
    shell.note(message, 'err');
  }

  async function save() {
    shell.ui.errors.clear();
    const {config, secrets, problems} = fromDraft(app.draft);
    if (problems.length) {
      for (const p of problems) shell.ui.errors.set(p.key, p.message);
      show(problems[0], problems[0].message);
      return;
    }
    let result, uses;
    try {
      ({uses} = await shell.busy('Saving…', call('mcp.status')));
      result = await shell.busy('Saving…', call('mcp.config.set', {config, secrets, baseVersion: app.stored.version}));
    } catch (e) {
      if (e.code === 'version_conflict') { await conflict(); return; }
      if (e.code !== 'invalid_config') throw e;
      const path = e.data?.path ?? '';
      show(fieldOf(path, app.draft), e.message.startsWith(`${path}: `) ? e.message.slice(path.length + 2) : e.message);
      return;
    }
    const {tools: _, description: __, ...before} = app.stored.config ?? {};
    // What was saved is known here: reading the state may fail without making the save look failed.
    app.stored = {config, version: result.version, secrets: secretNames(config).map(name => ({name, set: !result.missingSecrets.includes(name)}))};
    app.tested = null;
    const {overwrites} = app;
    app.reset();
    await app.readStatus().catch(() => {});
    const {tools: ___, description: ____, ...after} = config;
    if (Object.keys(secrets).length || !isDeepStrictEqual(before, after)) app.tools = null;
    shell.refresh();
    const closed = uses ? ` ${uses} open connection${uses > 1 ? 's were' : ' was'} closed; agents reconnect.` : '';
    const kept = overwrites ? app.stored.secrets.filter(s => s.set && !Object.hasOwn(secrets, s.name)).map(s => s.name) : [];
    if (result.missingSecrets.length) shell.note(`Saved.${closed} Secrets without a value: ${result.missingSecrets.join(', ')}`, 'warn');
    else if (kept.length) shell.note(`Saved.${closed} The secrets keep the values set elsewhere: ${kept.join(', ')}. Check them.`, 'warn');
    else if (app.status.hint === NO_NETWORK) shell.note(`Saved.${closed} ${NO_NETWORK}`, 'warn');
    else if (needsSignIn(app.status, app.stored.config)) shell.note(`Saved.${closed} Sign in on the page Sign-in.`, 'warn');
    else shell.note(`Saved.${closed}`);
  }

  async function conflict() {
    const answer = await shell.ask('The configuration was changed elsewhere.', [{label: 'Load theirs', value: 'load'}, {label: 'Overwrite', value: 'overwrite', kind: 'danger'}]);
    if (answer === 'load') {
      app.tools = null;
      await app.load();
      shell.refresh();
      shell.note('Loaded the other version.');
    } else if (answer === 'overwrite') {
      // Their version becomes the saved one: Discard shows it, and the draft stays a change to it.
      app.stored = await call('mcp.config.get');
      const theirs = toDraft(app.stored.config, app.stored.secrets), isSet = new Map(app.stored.secrets.map(s => [s.name, s.set]));
      app.saved = snapshot(theirs);
      Object.assign(app.draft, {origin: theirs.origin, storedNames: theirs.storedNames});
      for (const s of [...app.draft.env, ...app.draft.headers, app.draft.token, app.draft.oauth.clientSecret]) if (s.secretName) s.set = isSet.get(s.secretName) ?? false;
      app.overwrites = true;
      await save();
    } else shell.note('Not saved.', 'warn');
  }

  return shell;
}

/** Whether the stored connection waits for signing in. */
export const needsSignIn = (status, config) => config?.auth.type === 'oauth' && ['missing', 'expired'].includes(status.auth);
