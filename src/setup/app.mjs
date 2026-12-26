// The setup application of one connection: what is stored, what is typed, and saving. It talks to the APP only through
// its methods and never gets the value of a stored secret.
import { isDeepStrictEqual } from 'node:util';
import { openShell } from '@flinbein/pappai-tui/shell';
import { fieldOf, fromDraft, toDraft } from './model.mjs';
import { pages } from './pages.mjs';

/**
 * @param {import('@opentui/core').CliRenderer} renderer
 * @param {object} options
 * @param {string} options.id the APP
 * @param {(method: string, input?: object) => Promise<any>} options.call calls a method of the APP
 * @param {() => Promise<number>} options.signIn signs in on the plain terminal, returns the exit code
 * @param {() => void} options.onExit
 */
export async function openSetup(renderer, {id, call, signIn, onExit}) {
  // tools: {list?, error?, reading?} of the stored connection, null to read it again; tested: the last test of it.
  const app = {id, call, signIn, draft: null, stored: null, status: null, saved: null, tools: null, tested: null};
  const snapshot = draft => JSON.stringify(fromDraft(draft));
  app.reset = () => { app.draft = toDraft(app.stored.config, app.stored.secrets); app.saved = snapshot(app.draft); };
  app.load = async () => {
    [app.stored, app.status] = await Promise.all([call('mcp.config.get'), call('mcp.status')]);
    app.tested = null;
    app.reset();
  };
  app.readStatus = async () => { app.status = await call('mcp.status'); };
  app.isDirty = () => snapshot(app.draft) !== app.saved;
  await app.load();
  const shell = app.shell = openShell(renderer, {title: ['MCP connection', 'setup'], pages: pages(app), isDirty: app.isDirty, onSave: save, onDiscard: app.reset, onExit});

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
    await app.load();
    const {tools: ___, description: ____, ...after} = app.stored.config;
    if (Object.keys(secrets).length || !isDeepStrictEqual(before, after)) app.tools = null;
    shell.refresh();
    const closed = uses ? ` ${uses} open connection${uses > 1 ? 's were' : ' was'} closed; agents reconnect.` : '';
    if (result.missingSecrets.length) shell.note(`Saved.${closed} Secrets without a value: ${result.missingSecrets.join(', ')}`, 'warn');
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
      const {version, secrets} = await call('mcp.config.get');
      app.stored.version = version;
      app.draft.storedNames = secrets.map(s => s.name);
      await save();
    } else shell.note('Not saved.', 'warn');
  }

  return shell;
}

/** Whether the stored connection waits for signing in. */
export const needsSignIn = (status, config) => config?.auth.type === 'oauth' && ['missing', 'expired'].includes(status.auth);
