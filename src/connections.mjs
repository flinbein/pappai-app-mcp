// The connections that the methods of the server share. A server of 2026-07-28 over HTTP keeps no session, so one
// connection serves everybody. Any other server may remember its client: every caller gets a connection of its own.
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { methodOptions } from './config.mjs';

/** Who may take what a call has left: its lease, or its node without one. */
export const ownerOf = call => call.lease ?? call.from;
/** Whose connection a call works through: the same lease with another tag is another session of an agent. */
export const callerOf = call => JSON.stringify([ownerOf(call), Object.entries(call.tag ?? {}).sort()]);

const SHARED = 'shared';

export class Connections {
  #o; #entries = new Map(); #opening = new Set(); #era; #generation = 0;

  /** @param onOpen (client, entry) => void: called for every new connection before it is used */
  constructor({store, upstream, capabilities = () => ({}), onOpen = () => {}}) { this.#o = {store, upstream, capabilities, onOpen}; }

  /** Open connections, those that are being opened or still work after closeAll() included. */
  get size() { return this.#opening.size; }

  /** fn(client, entry) with the connection of the caller. It stays open for the next call until it has been idle for long enough. */
  async run(caller, fn, {signal} = {}) {
    const entry = await this.#take(caller, signal);
    try {
      const client = await abortable(entry.ready, signal);
      return await fn(client, entry);
    } finally {
      entry.busy--;
      this.#rest(entry);
    }
  }

  /** The connection is of no use for the next call; the calls that work through it go on. */
  retire(entry) {
    if (this.#entries.get(entry.key) === entry) this.#entries.delete(entry.key);
    entry.retired = true;
    clearTimeout(entry.timer);
    if (!entry.busy) this.#close(entry);
  }

  /** Ends every connection and with them the calls, which fail with the error. */
  closeAll(error) {
    this.#generation++;
    this.#era = undefined;
    for (const entry of [...this.#opening]) {
      this.retire(entry);
      entry.abort.abort(error);
      for (const flow of entry.flows) flow.abort(error);
      this.#close(entry);
    }
  }

  async #take(caller, signal) {
    for (;;) {
      signal?.throwIfAborted();
      const http = this.#o.store.config?.transport === 'http';
      const entry = this.#entries.get(SHARED) ?? this.#entries.get(caller) ?? (http && !this.#era ? undefined : this.#open(http && this.#era === 'modern' ? SHARED : caller));
      if (entry) { entry.busy++; clearTimeout(entry.timer); return entry; }
      // The first connection tells whether the server keeps sessions; the others wait for it.
      const first = [...this.#entries.values()][0];
      if (first) { await abortable(first.ready.catch(() => {}), signal); continue; }
      const own = this.#open(caller);
      own.busy++;
      return own;
    }
  }

  #open(key) {
    const {store, upstream, capabilities, onOpen} = this.#o, {connections} = methodOptions(store.config);
    if (this.#entries.size >= connections) {
      const idle = [...this.#entries.values()].filter(e => !e.busy).sort((a, b) => a.since - b.since)[0];
      if (!idle) throw new MethodError('too_many_connections', `All ${connections} connections to the MCP server are busy; try again later`);
      this.retire(idle);
    }
    const entry = {key, busy: 0, since: 0, flows: new Set(), abort: new AbortController(), client: null}, generation = this.#generation;
    this.#entries.set(key, entry);
    this.#opening.add(entry);
    entry.ready = upstream.connect({signal: entry.abort.signal, capabilities: capabilities()}).then(client => {
      if (generation !== this.#generation) { void upstream.close(client); throw entry.abort.signal.reason; }
      entry.client = client;
      client.onclose = () => this.retire(entry);
      this.#era = client.getProtocolEra();
      if (store.config.transport === 'http' && !entry.retired) {
        if (this.#era === 'modern' && key !== SHARED) { this.#entries.delete(key); entry.key = SHARED; this.#entries.set(SHARED, entry); }
        // The server keeps sessions after all: those who wait for this connection are its last ones.
        if (this.#era !== 'modern' && key === SHARED) this.retire(entry);
      }
      onOpen(client, entry);
      return client;
    });
    entry.ready.catch(() => this.retire(entry));
    return entry;
  }

  #rest(entry) {
    if (entry.busy) return;
    if (entry.retired) { this.#close(entry); return; }
    entry.since = performance.now();
    entry.timer = setTimeout(() => this.retire(entry), methodOptions(this.#o.store.config).idleMs);
    entry.timer.unref?.();
  }

  #close(entry) {
    clearTimeout(entry.timer);
    if (entry.closing) return;
    entry.closing = true;
    void entry.ready.then(client => this.#o.upstream.close(client)).catch(() => {}).finally(() => this.#opening.delete(entry));
  }
}

/** The promise, or the reason of the signal if that comes first. The work behind the promise goes on. */
export function abortable(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) { promise.catch(() => {}); abort(); return; }
    signal.addEventListener('abort', abort, {once: true});
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
