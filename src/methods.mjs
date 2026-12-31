// The methods of the APP that its persistent process serves.
import { networkInterfaces } from 'node:os';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { UnauthorizedError } from '@modelcontextprotocol/client';
import { methodOptions, NO_NETWORK, validateTools } from './config.mjs';
import { toolFilter } from './filter.mjs';
import { serve } from './gateway.mjs';
import { manifest } from './manifest.mjs';
import { OAuth, PASTE_URI } from './oauth.mjs';
import { ServerMethods } from './tools.mjs';
import { Upstream } from './upstream.mjs';

const hasNetwork = () => Object.values(networkInterfaces()).flat().some(i => i && !i.internal);

/**
 * online: whether the process has a network, for the hint of mcp.status
 * dir: where the methods of the server keep files and the last list; without it there are no such methods
 */
export function createMethods({store, runtime, online = hasNetwork, dir, server: serverOptions}) {
  const changed = () => { runtime.publish('mcp.status.changed', {auth: auth()}).catch(() => {}); };
  const oauth = new OAuth(store, {onChange: changed});
  const upstream = new Upstream(store, {oauth});
  const uses = new Set();
  const server = dir ? new ServerMethods({store, upstream, runtime, dir, fixed: manifest('', '').features, signedIn: () => store.config?.auth.type !== 'oauth' || oauth.state === 'ok', ...serverOptions}) : null;

  store.onConfigChange(() => {
    upstream.lastError = null;
    const error = new MethodError('config_changed', 'The configuration changed; connect again');
    for (const abort of uses) abort.abort(error);
    void server?.reset(error);
    changed();
  });

  function auth() {
    if (!store.config || store.missingSecrets.length) return 'missing';
    if (store.config.auth.type === 'oauth' && oauth.state !== 'ok') return oauth.state;
    return upstream.lastError ? 'error' : 'ok';
  }

  const offline = () => store.config?.transport === 'http' && !online();

  function hint(state) {
    if (!store.config) return 'Set the connection up with mcp.setup in a terminal, or with mcp.config.set';
    if (store.missingSecrets.length) return `Secrets that are not set: ${store.missingSecrets.join(', ')}`;
    if (offline()) return NO_NETWORK;
    if (state === 'missing' || state === 'expired') return 'Sign in with mcp.authorize, or with mcp.authorize.start and mcp.authorize.finish';
    return undefined;
  }

  const configured = () => { if (!store.config) throw new MethodError('not_configured', 'The MCP connection is not configured'); return store.config; };

  // The library reports what a server or a network said; none of it may carry a secret out. Without a network it knows
  // only that a request failed.
  const messageOf = e => (e.code === 'mcp_unavailable' && offline() ? NO_NETWORK : upstream.redact(e.message));
  const clean = fn => async (...args) => {
    try { return await fn(...args); } catch (e) {
      if (e instanceof MethodError) e.message = messageOf(e);
      throw e;
    }
  };

  async function withClient(signal, fn) {
    const client = await upstream.connect({signal});
    try {
      const result = await fn(client);
      upstream.lastError = null;
      server?.answered();
      return result;
    } catch (e) {
      if (e instanceof MethodError) throw e;
      if (e instanceof UnauthorizedError) throw upstream.fail(new MethodError('auth_missing', 'The server requires signing in'));
      throw upstream.fail(new MethodError('mcp_unavailable', upstream.redact(`The MCP server did not answer: ${e.message}`)));
    } finally { await upstream.close(client); }
  }

  // Every tool of the server, with whether the configuration allows it.
  async function listTools(client, signal) {
    const allows = toolFilter(store.config.tools);
    return (await upstream.listTools(client, {signal})).map(t => ({...t, allowed: allows(t)}));
  }

  async function redirectUri({redirect, redirectUri: preset}) {
    if (preset) return preset;
    if (redirect === 'paste') return PASTE_URI;
    const {url} = await runtime.me();
    if (!url) throw new MethodError('no_public_address', 'redirect: app needs a public address: give the APP the permission {"http": true}, or set auth.redirectUri');
    return new URL('/oauth/callback', url).href;
  }

  const methods = {
    'mcp.use': async ({tools}, {signal, stdin, stdout}) => {
      if (store.config && !methodOptions(store.config).use) throw new MethodError('disabled', 'mcp.use is off in the configuration of this APP: call the methods tools.NAME');
      if (tools !== undefined) validateTools(tools);
      const abort = new AbortController();
      const cancel = () => abort.abort(new MethodError('cancelled', 'The call was cancelled'));
      signal.addEventListener('abort', cancel, {once: true});
      uses.add(abort);
      try {
        const filter = toolFilter(configured().tools, tools);
        const client = await upstream.connect({signal: abort.signal});
        let streams;
        try { streams = await Promise.all([stdin(), stdout()]); } catch (e) { await upstream.close(client); throw e; }
        await serve({client, upstream, filter, stdin: streams[0], stdout: streams[1], signal: abort.signal});
      } finally {
        uses.delete(abort);
        signal.removeEventListener('abort', cancel);
      }
    },

    'mcp.status': async () => {
      const state = auth(), advice = hint(state);
      return {configured: !!store.config, ...(store.config ? {transport: store.config.transport} : {}), auth: state, ...(store.config?.auth.type === 'oauth' ? oauth.details : {}),
        ...(upstream.lastError ? {lastError: upstream.lastError} : {}), uses: uses.size, ...(server?.connections ? {connections: server.connections} : {}), ...(online() ? {} : {network: false}), ...(advice ? {hint: advice} : {})};
    },

    'mcp.tools': ({all = false}, {signal}) => withClient(signal, async client => ({tools: (await listTools(client, signal)).filter(t => all || t.allowed)
      .map(({name, title, description, annotations, allowed}) => ({name, ...(title ? {title} : {}), ...(description ? {description} : {}), ...(annotations ? {annotations} : {}), ...(all ? {allowed} : {})}))})),

    'mcp.test': async (_, {signal}) => {
      const since = performance.now();
      const ms = () => Math.round(performance.now() - since);
      try {
        return await withClient(signal, async client => {
          const {name, version} = client.getServerVersion() ?? {};
          return {ok: true, serverInfo: {name, version}, protocol: client.getProtocolEra(), tools: (await listTools(client, signal)).filter(t => t.allowed).length, ms: ms()};
        });
      } catch (e) {
        if (!(e instanceof MethodError)) throw e;
        return {ok: false, ms: ms(), error: {code: e.code, message: messageOf(e)}};
      }
    },

    'mcp.config.get': async () => ({config: store.config, version: store.version, secrets: store.secretNames.map(name => ({name, set: store.secret(name) !== undefined}))}),
    'mcp.config.set': input => store.setConfig(input),

    'mcp.authorize.start': async () => {
      const {auth: a} = configured();
      if (a.type === 'command') throw new MethodError('terminal_required', 'This connection signs in with a program: use mcp.authorize in a terminal');
      if (a.type !== 'oauth') throw new MethodError('not_applicable', `auth ${a.type} needs no sign-in`);
      return {...await oauth.start({redirectUri: await redirectUri(a)}), redirect: a.redirect};
    },
    'mcp.authorize.finish': async input => {
      const result = await oauth.finish(input);
      upstream.lastError = null;
      void server?.refresh();
      return result;
    },
    'mcp.logout': async () => {
      const result = await oauth.logout();
      server?.close(new MethodError('auth_missing', 'The sign-in was forgotten'));
      return result;
    },
    ...(server ? {'mcp.file.get': (input, ctx) => server.file(input, ctx)} : {}),
  };
  return {methods: Object.fromEntries(Object.entries(methods).map(([k, fn]) => [k, clean(fn)])), oauth, upstream, server,
    /** A method that the server gave the APP. */
    find: name => { const fn = server?.find(name); return fn && clean(fn); },
    /** Whether something would be lost or cut off if the process ended now. */
    get busy() { return uses.size > 0 || oauth.pending || !!server?.busy; }};
}
