// The methods that stand for what the server offers: its tools, resources and prompts.
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { posix, join } from 'node:path';
import { leaseFiles } from '@flinbein/pappai-agent-kit/files';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { ProtocolError, SdkHttpError, UnauthorizedError } from '@modelcontextprotocol/client';
import { catalog } from './catalog.mjs';
import { methodOptions } from './config.mjs';
import { Connections, callerOf, ownerOf } from './connections.mjs';
import { FileStore } from './file-store.mjs';
import { toolFilter } from './filter.mjs';
import { Flow, Questions } from './questions.mjs';
import { fileName, present } from './results.mjs';
import { answering } from './upstream.mjs';

// The timeout of the APP decides, not that of the library.
const NEVER = 2 ** 31 - 1;
// The list of a server that says nothing of its changes is asked for again after this.
const FRESH_MS = 10 * 60_000;
const RECENT_MS = 60_000;
const URL_REQUIRED = -32042;
const GROUPS = ['tools', 'resources', 'prompts'];
const anything = {'~standard': {version: 1, vendor: 'pappai', validate: value => ({value})}};
const isObject = v => typeof v === 'object' && v !== null && !Array.isArray(v);

export class ServerMethods {
  #o; #files; #questions; #connections; #server = null; #catalog; #published = null; #publishing = Promise.resolve(); #refreshing = null; #handlers;

  /**
   * @param dir where files and the last list of the server stay between processes
   * @param fixed the features that the manifest always has: mcp.use and mcp.file.get come and go with `expose`
   * @param signedIn () => whether asking the server makes sense
   * @param openLease (id) => the files of a lease
   */
  constructor({store, upstream, runtime, dir, fixed, signedIn = () => true, waitMs, now = Date.now, openLease = leaseFiles, log = m => console.error(m)}) {
    this.#o = {store, upstream, runtime, dir, fixed, signedIn, now, openLease, log};
    this.#files = new FileStore(join(dir, 'files'), {now});
    this.#questions = new Questions({waitMs});
    this.#connections = new Connections({store, upstream, capabilities: () => this.#capabilities(), onOpen: (client, entry) => this.#opened(client, entry)});
    this.#handlers = {
      'resources.list': (input, ctx) => this.#ask('resources/list', input, ctx),
      'resources.templates': (input, ctx) => this.#ask('resources/templates/list', input, ctx),
      'resources.read': (input, ctx) => this.#ask('resources/read', input, ctx, {uri: input.uri}, 'resource'),
      'prompts.list': (input, ctx) => this.#ask('prompts/list', input, ctx),
      'prompts.get': (input, ctx) => this.#ask('prompts/get', input, ctx, {name: input.name, ...(input.arguments ? {arguments: input.arguments} : {})}, input.name),
    };
    this.#server = this.#load();
    this.#catalog = catalog(this.#server, store.config);
  }

  get connections() { return this.#connections.size; }
  get busy() { return this.#connections.size > 0 || this.#questions.size > 0 || this.#refreshing !== null; }

  /** The function of a method that the server gave the APP, undefined for another name. */
  find(name) {
    const tool = this.#catalog.names.get(name);
    if (tool !== undefined) return (input, ctx) => this.#ask('tools/call', input, ctx, {name: tool, arguments: input.arguments ?? {}}, tool);
    if (Object.hasOwn(this.#handlers, name) && Object.hasOwn(this.#catalog.features, name)) return this.#handlers[name];
    // The list that pappai shows may be older than this one.
    if (GROUPS.includes(name.split('.')[0])) return () => { throw new MethodError('not_available', `${name}: the MCP server does not offer it, or the configuration of the APP does not allow it. See help for the present list`); };
    return undefined;
  }

  /** mcp.file.get */
  async file({file, out}, ctx) {
    const {data, mimeType} = this.#files.get(ownerOf(ctx.call), file);
    if (out === undefined) {
      if (!ctx.call.streams?.stdout) throw new MethodError('invalid_input', 'Give a folder in `out`, or take the file from stdout', {path: '/out'});
      await deliver(await ctx.stdout(), data);
      return {mimeType, size: data.length};
    }
    const folder = await this.#folder(out, ctx.call);
    await unused(ctx);
    try { return {mimeType, size: data.length, path: await folder.save(data, mimeType, 'file')}; } finally { folder.close(); }
  }

  /** At the start of the process: shows the list that is known, and asks the server for the present one. */
  async start() {
    await this.publish();
    if (!this.#server || this.#server.at + FRESH_MS <= this.#o.now()) await this.refresh();
  }

  /** After a new configuration or a sign-in. */
  async reset(error) {
    this.#connections.closeAll(error);
    this.#server = this.#load();
    this.#catalog = catalog(this.#server, this.#o.store.config);
    await this.publish();
    await this.refresh();
  }

  close(error) { this.#connections.closeAll(error); }

  /** The server has answered: a list that is missing or old is read now. */
  answered() { if (!this.#server || this.#server.at + FRESH_MS <= this.#o.now()) void this.refresh(); }

  /** Asks the server what it offers; a failure leaves the list as it was and is seen in mcp.status. */
  refresh(client) {
    const {store, upstream, signedIn} = this.#o;
    if (!store.config || !methodOptions(store.config).methods || store.missingSecrets.length || !signedIn()) return Promise.resolve();
    const {version} = store;
    return this.#refreshing ??= (async () => {
      const own = client ?? await upstream.connect();
      try {
        const server = {version, at: this.#o.now(), tools: await upstream.listTools(own), capabilities: own.getServerCapabilities() ?? {}, instructions: own.getInstructions()};
        if (version !== store.version) return;
        this.#server = server;
        this.#catalog = catalog(server, store.config);
        this.#save(server);
        await this.publish();
      } finally { if (!client) await upstream.close(own); }
    })().catch(e => { this.#o.log(`The list of the MCP server: ${upstream.redact(e.message)}`); }).finally(() => {
      this.#refreshing = null;
      // The configuration changed in the meantime: this was the list of another one.
      return version === store.version ? undefined : this.refresh();
    });
  }

  /** Brings the features of the APP in line with the catalog. */
  publish() {
    return this.#publishing = this.#publishing.then(async () => {
      const {runtime, store} = this.#o, {features, version} = this.#catalog, options = methodOptions(store.config);
      this.#published ??= await this.#shown();
      const want = {...features}, key = `${version} ${options.use} ${options.methods}`;
      if (this.#published.key === key) return;
      const change = {};
      for (const name of this.#published.names) if (!Object.hasOwn(want, name)) change[name] = null;
      Object.assign(change, want);
      // The manifest has both of them; only a restart of the APP brings a removed one back.
      const {'mcp.use': use, 'mcp.file.get': file} = this.#o.fixed;
      change['mcp.use'] = options.use ? use : null;
      change['mcp.file.get'] = options.methods ? file : null;
      await runtime.update({features: change});
      this.#published = {key, names: Object.keys(want)};
    }).catch(e => { this.#published = null; this.#o.log(`The methods of the MCP server are not shown: ${e.code ?? ''} ${e.message}`); });
  }

  // What pappai shows now: the process may have slept since it published the list.
  async #shown() {
    const {runtime} = this.#o, {id} = await runtime.me();
    const shown = await runtime.help(id, {features: [...GROUPS, ...GROUPS.map(g => `${g}.**`), 'mcp.use', 'mcp.file.get'], description: false});
    const names = Object.keys(shown).filter(n => GROUPS.includes(n.split('.')[0]));
    const version = GROUPS.map(g => shown[g]?.version).find(Boolean) ?? '';
    return {names, key: `${version} ${Object.hasOwn(shown, 'mcp.use')} ${Object.hasOwn(shown, 'mcp.file.get')}`};
  }

  #capabilities() {
    const {links, forms} = methodOptions(this.#o.store.config).questions;
    return links || forms ? {elicitation: {...(forms ? {form: {}} : {}), ...(links ? {url: {}} : {})}} : {};
  }

  #opened(client, entry) {
    if (client.getProtocolEra() !== 'modern') {
      // A server before 2026-07-28 asks in a request of its own and does not say for which call: with several it cannot be told.
      if (client.getServerCapabilities()?.tools?.listChanged) client.setNotificationHandler('notifications/tools/list_changed', () => { void (this.#refreshing ?? Promise.resolve()).then(() => this.refresh(client)); });
      if (this.#capabilities().elicitation) client.setRequestHandler('elicitation/create', ({params}) => {
        const [flow, other] = entry.flows;
        return flow && !other ? flow.ask(params) : {action: 'cancel'};
      });
    }
    if (!this.#server || this.#server.at + FRESH_MS <= this.#o.now()) void this.refresh(client);
  }

  // One method: a new request, or the answer to the question of an older one.
  async #ask(request, input, ctx, params, what) {
    const {call, signal} = ctx, {upstream, store} = this.#o, options = methodOptions(store.config);
    const plain = params === undefined, owner = ownerOf(call), {answer, out, raw = false, ...asked} = input;
    const readOnly = request !== 'tools/call' || this.#catalog.features[call.method]?.readOnly === true;
    const about = {owner, method: call.method, input: asked};
    if (raw && !call.streams?.stdout) throw new MethodError('invalid_input', 'raw needs the stdout stream of the call', {path: '/raw'});
    const limit = AbortSignal.timeout(options.timeoutMs);
    const late = new MethodError('timeout', `The MCP server did not answer in ${options.timeoutMs / 60_000} minutes${maybe(readOnly)}`);
    const ended = new AbortController();
    const cancelled = () => ended.abort(new MethodError('cancelled', 'The call was cancelled')), expired = () => ended.abort(late);
    signal.addEventListener('abort', cancelled, {once: true});
    limit.addEventListener('abort', expired, {once: true});
    if (signal.aborted) cancelled();
    let folder;
    try {
      if (out !== undefined && !raw) folder = await this.#folder(out, call);
      const flow = answer ? this.#questions.take(answer, about) : this.#start(request, params ?? asked, about, callerOf(call), {plain, what});
      let result;
      try { result = await this.#questions.follow(flow, ended.signal); } catch (e) { throw this.#error(e, readOnly); }
      upstream.lastError = null;
      if (raw) {
        const text = Buffer.from(JSON.stringify(result));
        await deliver(await ctx.stdout(), text);
        if (result.isError) throw failed(result);
        return {};
      }
      const shown = await present(result, async (data, mimeType) => {
        // The work of the tool is done: a folder that has become useless must not take its answer away.
        if (folder) try { return {path: await folder.save(data, mimeType, what ?? request)}; } catch (e) { this.#o.log(`A file for the caller: ${e.code} ${e.message}`); }
        return {file: this.#files.put(owner, data, mimeType)};
      });
      if (result.isError) throw failed(result, shown);
      return shown;
    } finally {
      if (!raw) await unused(ctx);
      signal.removeEventListener('abort', cancelled);
      limit.removeEventListener('abort', expired);
      folder?.close();
    }
  }

  #start(request, params, about, caller, {plain}) {
    return new Flow(about).start(flow => this.#connections.run(caller, async (client, entry) => {
      if (!plain) entry.flows.add(flow);
      try {
        return await flow.rounds(extra => this.#send(client, request, {...params, ...extra}, flow));
      } catch (e) {
        // The server has forgotten the session, or the way to it is broken: the next call opens a new connection.
        if (!(e instanceof ProtocolError) && !(e instanceof MethodError) && !flow.signal.aborted) this.#connections.retire(entry);
        throw e;
      } finally { entry.flows.delete(flow); }
    }, {signal: flow.signal}));
  }

  // When the stream of the answer breaks off before the answer, the library waits on for ever with an older server.
  async #send(client, method, params, flow) {
    const lost = new AbortController();
    let settled = false;
    const ended = () => { setTimeout(() => { if (!settled) lost.abort(new Error('the connection ended before the answer')); }, 1000).unref(); };
    try {
      return await answering.run({tooLarge: () => flow.tooLarge(), ended}, () => this.#request(client, method, params, {signal: AbortSignal.any([flow.signal, lost.signal]), timeout: NEVER, allowInputRequired: true}));
    } catch (e) { throw lost.signal.aborted ? lost.signal.reason : e; } finally { settled = true; }
  }

  #request(client, method, params, options) {
    if (method !== 'tools/call' || client.getProtocolEra() !== 'modern') return client.request({method, params}, anything, options);
    // The library makes headers from the schema of the input. It would also refuse an answer that does not match the
    // schema of the output, when the tool has done its work already: it does not get that one.
    const {outputSchema, ...toolDefinition} = this.#server?.tools.find(t => t.name === params.name) ?? {name: params.name, inputSchema: {type: 'object'}};
    return client.callTool(params, {...options, toolDefinition});
  }

  #error(e, readOnly) {
    const {upstream, store} = this.#o;
    if (e instanceof MethodError) return e;
    if (e instanceof UnauthorizedError) return upstream.fail(new MethodError('auth_missing', 'The server requires signing in'));
    if (e instanceof ProtocolError) {
      const [question] = e.code === URL_REQUIRED && Array.isArray(e.data?.elicitations) ? e.data.elicitations : [];
      if (question && methodOptions(store.config).questions.links) return new MethodError('input_required', `${question.message} Open the address, then repeat the call without \`answer\``, {mode: 'url', message: question.message, url: question.url});
      // The tool may be gone since the list was read.
      if (this.#server && this.#server.at + RECENT_MS <= this.#o.now()) void this.refresh();
      return new MethodError('mcp_error', upstream.redact(e.message), {code: e.code, ...(e.data === undefined ? {} : {data: upstream.redact.value(e.data)})});
    }
    const lost = e instanceof SdkHttpError && e.status === 404 ? 'The MCP server has forgotten the session; repeat the call' : `The MCP server did not answer: ${upstream.redact(e.message)}${maybe(readOnly)}`;
    return upstream.fail(new MethodError('mcp_unavailable', lost));
  }

  async #folder(out, call) {
    const at = posix.normalize(out).replace(/(.)\/$/, '$1');
    if (!at.startsWith('/') || out.includes('\0')) throw new MethodError('invalid_input', 'out is an absolute path', {path: '/out'});
    if (!call.lent) throw new MethodError('permission_denied', `Lend the folder with the call: write: [${JSON.stringify(at)}], or --write ${at}`, {path: '/out'});
    const files = await this.#o.openLease(call.lent);
    try { await files.checkFolder(at); } catch (e) { files.close(); throw e; }
    let made, n = 0;
    const unique = randomBytes(3).toString('hex');
    return {
      close: () => files.close(),
      save: async (data, mimeType, what) => {
        await (made ??= files.mkdir(at));
        const path = posix.join(at, fileName(what, unique, ++n, mimeType));
        await files.create(path, data);
        return path;
      },
    };
  }

  // The list as the server gave it to this version of the configuration.
  #load() {
    try {
      const server = JSON.parse(readFileSync(join(this.#o.dir, 'server.json'), 'utf8'));
      return server.version === this.#o.store.version && Array.isArray(server.tools) && isObject(server.capabilities) ? server : null;
    } catch { return null; }
  }
  #save(server) {
    const {dir, log} = this.#o, file = join(dir, 'server.json');
    try { mkdirSync(dir, {recursive: true, mode: 0o700}); writeFileSync(`${file}.new`, JSON.stringify(server), {mode: 0o600}); renameSync(`${file}.new`, file); } catch (e) { log(`The list of the MCP server is not stored: ${e.code}`); }
  }
}

const maybe = readOnly => (readOnly ? '' : '. The tool may have done its work all the same: check before you repeat the call');

/** The error of a tool, with its answer. */
function failed(result, shown) {
  const text = (result.content ?? []).filter(b => b?.type === 'text').map(b => b.text).join('\n').trim();
  return new MethodError('tool_failed', text.length > 1000 ? `${text.slice(0, 1000).toWellFormed()}…` : text || 'The tool failed', shown);
}

// pappai call offers stdout whenever it is redirected, and pappai waits a while for a stream that is not opened.
const unused = async ({call, stdout}) => { if (call.streams?.stdout) try { (await stdout()).end(); } catch { /* the caller is gone */ } };

const deliver = (stream, data) => new Promise((resolve, reject) => {
  // The caller may close its end before it has read everything.
  stream.once('error', reject).once('close', resolve);
  stream.end(data, resolve);
});
