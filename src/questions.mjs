// A request to the server that may ask something before it answers (elicitation). A method cannot wait for a person, so
// it ends with input_required and the request goes on without it; the next call of the method brings the answer.
import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { abortable } from './connections.mjs';

const WAIT_MS = 15 * 60_000;
// Rounds in which a server of 2026-07-28 asks again.
const MAX_ROUNDS = 20;
// A request whose question nobody answered may still end by itself; after this it is cancelled.
const GIVE_UP_MS = 60_000;

/** One request with its questions. work(flow) resolves with the result of the server. */
export class Flow {
  #asked = []; #wake = () => {}; #outcome; #abort = new AbortController();

  /** @param about {owner, method, input}: who may answer, and by which call */
  constructor(about) { this.about = about; }
  get signal() { return this.#abort.signal; }
  abort(reason) { this.#abort.abort(reason); }
  tooLarge() { this.abort(new MethodError('result_too_large', 'The answer of the MCP server is larger than 64 MiB. The request may have been carried out')); }

  start(work) {
    const settle = outcome => { this.#outcome ??= outcome; this.#wake(); };
    // Whoever aborts gives the reason; the library only says that the request was aborted.
    abortable(work(this), this.signal).then(result => settle({result}), error => settle({error: this.signal.aborted ? this.signal.reason : error}));
    return this;
  }

  /** Asks the caller: {mode, message, requestedSchema | url} => {action, content?}. */
  ask(params) {
    return new Promise(resolve => { this.#asked.push({params, resolve}); this.#wake(); });
  }

  /** The next thing to tell the caller: {result}, {error} or {question: {params, resolve}}. */
  async next() {
    while (!this.#outcome && !this.#asked.length) await new Promise(r => { this.#wake = r; });
    return this.#outcome ?? {question: this.#asked.shift()};
  }

  /** Sends the request again with the answers for as long as a server of 2026-07-28 asks. send(params) => result. */
  async rounds(send) {
    let extra = {};
    for (let i = 0; i < MAX_ROUNDS; i++) {
      const result = await send(extra);
      if (result?.resultType !== 'input_required') return result;
      const inputResponses = {};
      for (const [key, {method, params}] of Object.entries(result.inputRequests ?? {})) {
        if (method !== 'elicitation/create') throw new MethodError('not_supported', `The MCP server wants ${method}, which this APP does not support`);
        inputResponses[key] = await this.ask(params);
      }
      extra = {...(result.inputRequests ? {inputResponses} : {}), ...(result.requestState !== undefined ? {requestState: result.requestState} : {})};
    }
    throw new MethodError('mcp_unavailable', 'The MCP server keeps asking for input');
  }
}

export class Questions {
  #open = new Map(); #waitMs;
  constructor({waitMs = WAIT_MS} = {}) { this.#waitMs = waitMs; }
  get size() { return this.#open.size; }

  /** The flow that the answer continues. Only the call that got the question may answer it, once. */
  take({id, action, content}, {owner, method, input}) {
    const q = this.#open.get(id);
    if (!q || q.flow.about.owner !== owner || q.flow.about.method !== method || !isDeepStrictEqual(q.flow.about.input, input))
      throw new MethodError('unknown_question', 'No such question for this call: it is answered, too old, or was asked about another input. Repeat the call without `answer` to start again', {id});
    this.#forget(id);
    q.resolve(action === 'accept' && content !== undefined ? {action, content} : {action});
    return q.flow;
  }

  /** The result of the flow; throws input_required when the server asks. The signal cancels a request that nobody waits for. */
  async follow(flow, signal) {
    const cancel = () => flow.abort(signal.reason);
    signal.addEventListener('abort', cancel, {once: true});
    if (signal.aborted) cancel();
    let next;
    try { next = await flow.next(); } finally { signal.removeEventListener('abort', cancel); }
    if (next.error) throw next.error;
    if (!next.question) return next.result;
    const {params: {mode = 'form', message, requestedSchema, url}, resolve} = next.question, id = `q_${randomBytes(9).toString('hex')}`;
    const timer = setTimeout(() => {
      this.#forget(id);
      resolve({action: 'cancel'});
      setTimeout(() => flow.abort(new MethodError('cancelled', 'Nobody answered the question')), GIVE_UP_MS).unref();
    }, this.#waitMs);
    this.#open.set(id, {flow, resolve, timer});
    // A connection that closes takes its questions with it.
    flow.signal.addEventListener('abort', () => this.#forget(id), {once: true});
    throw new MethodError('input_required', message, {id, mode, message, ...(mode === 'url' ? {url} : {schema: requestedSchema})});
  }

  #forget(id) {
    clearTimeout(this.#open.get(id)?.timer);
    this.#open.delete(id);
  }
}
