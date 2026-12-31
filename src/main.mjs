// The persistent process of the APP. It gets the stored configuration and sign-in on stdin.
import { createServer } from 'node:http';
import { text } from 'node:stream/consumers';
import { createRuntime, MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { callback } from './callback.mjs';
import { endWhenIdle } from './idle.mjs';
import { createMethods } from './methods.mjs';
import { Store } from './store.mjs';

// One broken connection must not end the others. Only the kind of the error is logged: its text may hold a secret.
process.on('unhandledRejection', e => console.error(`unhandled: ${e?.name} ${e?.code ?? ''}`));

let created, store;
// The process accepts calls before stdin is read; they wait for the store.
const ready = text(process.stdin).then(stored => {
  store = Store.fromStdin(stored, (key, value) => runtime.setSecret(key, value));
  created = createMethods({store, runtime, dir: '/tmp/pappai-mcp'});
  void created.server.start();
});
const NAMES = ['mcp.use', 'mcp.file.get', 'mcp.status', 'mcp.tools', 'mcp.test', 'mcp.config.get', 'mcp.config.set', 'mcp.authorize.start', 'mcp.authorize.finish', 'mcp.logout'];
const serve = find => async (input, ctx) => {
  idle.touch();
  try {
    await ready;
    const method = find();
    if (!method) throw new MethodError('unknown_method', `The handler does not serve ${ctx.call.method}`);
    return await method(input, ctx);
  } finally { idle.touch(); }
};
const runtime = createRuntime({methods: Object.fromEntries(NAMES.map(name => [name, serve(() => created.methods[name])])), fallback: name => serve(() => created.find(name))});

let requests = 0;
const web = callback(async input => { await ready; return created.methods['mcp.authorize.finish'](input); });
const http = createServer((req, res) => { requests++; res.once('close', () => { requests--; idle.touch(); }); return web(req, res); }).listen('/run/pappai/http.sock');

const idle = endWhenIdle(() => !created || runtime.active > 0 || requests > 0 || created.busy, async () => {
  await runtime.sleep();
  // Whatever came in the meantime is answered by now; nothing new comes to this process.
  created.server.close(new MethodError('mcp_unavailable', 'The process ends'));
  http.close();
  await store.idle();
  process.exit(0);
});
await runtime.closed;
process.exit(0);
