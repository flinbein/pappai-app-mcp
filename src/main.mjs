// The persistent process of the APP. It gets the stored configuration and sign-in on stdin.
import { createServer } from 'node:http';
import { text } from 'node:stream/consumers';
import { createRuntime } from '@flinbein/pappai-agent-kit/runtime';
import { callback } from './callback.mjs';
import { createMethods } from './methods.mjs';
import { Store } from './store.mjs';

// One broken connection must not end the others. Only the kind of the error is logged: its text may hold a secret.
process.on('unhandledRejection', e => console.error(`unhandled: ${e?.name} ${e?.code ?? ''}`));

let created;
// The process accepts calls before stdin is read; they wait for the store.
const ready = text(process.stdin).then(stored => {
  created = createMethods({store: Store.fromStdin(stored, (key, value) => runtime.setSecret(key, value)), runtime});
});
const NAMES = ['mcp.use', 'mcp.status', 'mcp.tools', 'mcp.test', 'mcp.config.get', 'mcp.config.set', 'mcp.authorize.start', 'mcp.authorize.finish', 'mcp.logout'];
const runtime = createRuntime({methods: Object.fromEntries(NAMES.map(name => [name, async (input, ctx) => { await ready; return created.methods[name](input, ctx); }]))});

createServer(callback(async input => { await ready; return created.methods['mcp.authorize.finish'](input); })).listen('/run/pappai/http.sock');
await runtime.closed;
process.exit(0);
