// The only owner of the configuration and the tokens. Both are secrets of the APP: the process gets them on stdin at
// its start, keeps them in memory and writes every change back before it uses it.
import { isDeepStrictEqual } from 'node:util';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { secretNames, validateConfig } from './config.mjs';

const LIMIT = 65_536;
const RETIRED = 200;
const same = isDeepStrictEqual;

function parse(text, what) {
  if (!text) return null;
  try { return JSON.parse(text); } catch { console.error(`The stored ${what} is damaged and ignored`); return null; }
}

export class Store {
  #setSecret; #state; #oauth; #queue = Promise.resolve(); #listeners = new Set(); #retired = new Set();

  constructor({state, oauth}, setSecret) {
    this.#state = state ?? {v: 1, version: 0, config: null, secrets: {}};
    this.#oauth = oauth;
    this.#setSecret = setSecret;
  }

  /** @param {string} text {"config": "…", "oauth": "…"}: the values of the APP's secrets, empty when not set */
  static fromStdin(text, setSecret) {
    const {config = '', oauth = ''} = JSON.parse(text || '{}');
    return new Store({state: parse(config, 'configuration'), oauth: parse(oauth, 'sign-in')}, setSecret);
  }

  get config() { return this.#state.config; }
  get version() { return this.#state.version; }
  get oauth() { return this.#oauth; }
  /** The value of a secret of the configuration, undefined when it is not set. */
  secret(name) { return Object.hasOwn(this.#state.secrets, name) ? this.#state.secrets[name] : undefined; }
  get secretNames() { return this.config ? secretNames(this.config) : []; }
  get missingSecrets() { return this.secretNames.filter(n => this.secret(n) === undefined); }
  /** Every value that must not leave the APP, with the replaced ones: an answer to an older request may still name them. */
  get secretValues() { return [...new Set([...this.#current, ...this.#retired])]; }
  get #current() {
    const {client, tokens} = this.#oauth ?? {};
    return [...Object.values(this.#state.secrets), client?.client_secret, client?.registration_access_token,
      ...(client?.client_secret ? [Buffer.from(`${client.client_id}:${client.client_secret}`).toString('base64')] : []),
      tokens?.access_token, tokens?.refresh_token, tokens?.id_token].filter(v => typeof v === 'string' && v);
  }

  /** Resolves when every change so far is stored. */
  idle() { return this.#queue; }

  onConfigChange(listener) { this.#listeners.add(listener); return () => this.#listeners.delete(listener); }

  #retire() {
    for (const v of this.#current) { this.#retired.delete(v); this.#retired.add(v); }
    for (const v of this.#retired) { if (this.#retired.size <= RETIRED) break; this.#retired.delete(v); }
  }

  // One change at a time, whether the one before it failed or not.
  #serial(fn) {
    const run = this.#queue.then(fn);
    this.#queue = run.catch(() => {});
    return run;
  }

  /** secrets: {NAME: value, or null to delete}; the ones it does not name stay. */
  setConfig({config, secrets = {}, baseVersion}) {
    return this.#serial(async () => {
      if (baseVersion !== undefined && baseVersion !== this.version) throw new MethodError('version_conflict', `The configuration is at version ${this.version}`, {version: this.version});
      const next = validateConfig(config);
      const names = secretNames(next);
      const values = {};
      for (const n of names) if (this.secret(n) !== undefined) values[n] = this.secret(n);
      for (const [n, v] of Object.entries(secrets)) {
        const path = `/secrets/${n}`;
        if (!names.includes(n)) throw new MethodError('invalid_config', `${path}: the configuration does not use this secret`, {path});
        if (v !== null && (typeof v !== 'string' || !v)) throw new MethodError('invalid_config', `${path}: expected a non-empty string or null`, {path});
        if (v === null) delete values[n]; else values[n] = v;
      }
      const state = {v: 1, version: this.version + 1, config: next, secrets: values};
      const text = JSON.stringify(state);
      if (text.length > LIMIT) throw new MethodError('config_too_large', 'The configuration with its secrets must fit in 64 KiB');
      // Tokens belong to one server and one client: a changed address must never receive them.
      if (this.#oauth && (!same(this.config?.url, next.url) || !same(this.config?.auth, next.auth))) await this.#writeOauth(null);
      await this.#setSecret('config', text);
      this.#retire();
      this.#state = state;
      for (const listener of this.#listeners) listener();
      return {version: state.version, missingSecrets: this.missingSecrets};
    });
  }

  /**
   * @param {object | null} value
   * @param {() => boolean} [current] asked when the turn of this write comes: false drops the write
   * @returns {Promise<boolean>} whether it was written
   */
  setOauth(value, current = () => true) {
    return this.#serial(async () => {
      if (!current()) return false;
      await this.#writeOauth(value);
      return true;
    });
  }

  /** Forgets the sign-in, also one that is being written now, and returns it. */
  takeOauth() {
    return this.#serial(async () => {
      const value = this.#oauth;
      if (value) await this.#writeOauth(null);
      return value;
    });
  }

  async #writeOauth(value) {
    await this.#setSecret('oauth', value === null ? null : JSON.stringify(value));
    this.#retire();
    this.#oauth = value;
  }
}
