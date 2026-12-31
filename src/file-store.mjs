// Files of answers that the caller gave no folder for. They wait in the /tmp of the APP, which outlives the process.
import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';

const KEEP_MS = 3_600_000;
const TOTAL = 256 * 1024 * 1024;
const ID = /^f_[0-9a-f]{24}$/;

export class FileStore {
  #dir; #now; #total;
  constructor(dir, {now = Date.now, total = TOTAL} = {}) { this.#dir = dir; this.#now = now; this.#total = total; }

  /** Stores a file for the owner and returns its ID. */
  put(owner, data, mimeType) {
    mkdirSync(this.#dir, {recursive: true, mode: 0o700});
    this.sweep(data.length);
    const id = `f_${randomBytes(12).toString('hex')}`;
    writeFileSync(join(this.#dir, id), data, {mode: 0o600});
    // The description comes last: without it the file does not exist.
    writeFileSync(join(this.#dir, `${id}.json`), JSON.stringify({owner, mimeType, size: data.length, at: this.#now()}), {mode: 0o600});
    return id;
  }

  /** {data, mimeType} of a file of the owner. */
  get(owner, id) {
    const about = ID.test(id) ? this.#about(id) : null;
    if (!about || about.owner !== owner || about.at + KEEP_MS <= this.#now()) throw new MethodError('not_found', 'No such file. Files wait for one hour, for the lease or the node that made the call', {file: id});
    return {data: readFileSync(join(this.#dir, id)), mimeType: about.mimeType};
  }

  /** Deletes what is too old, and then the oldest until `space` more bytes fit. */
  sweep(space = 0) {
    let names;
    try { names = readdirSync(this.#dir); } catch { return; }
    const files = [...new Set(names.map(n => n.replace(/\.json$/, '')))].filter(id => ID.test(id)).map(id => ({id, ...this.#about(id)})).sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
    let total = files.reduce((n, f) => n + (f.size ?? 0), space);
    for (const {id, at = 0, size = 0} of files) {
      if (at + KEEP_MS > this.#now() && total <= this.#total) break;
      for (const name of [`${id}.json`, id]) rmSync(join(this.#dir, name), {force: true});
      total -= size;
    }
  }

  #about(id) { try { return JSON.parse(readFileSync(join(this.#dir, `${id}.json`), 'utf8')); } catch { return null; } }
}
