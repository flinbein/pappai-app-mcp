// mcp.authorize: signing in from a terminal. A process of its own for every call: OAuth goes through the methods of the
// APP, a login program of the server runs here with the server's environment.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { connectApp } from '@flinbein/pappai-agent-kit/runtime';

const LOOPBACK = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\]):\d+\//;

/** The environment of the configured server for its login program. */
export function commandEnv({config, secrets}, env = process.env) {
  const {MCP_APP_CONFIG: _, ...rest} = env;
  return {...rest, ...Object.fromEntries(Object.entries(config.env ?? {}).map(([k, v]) => [k, typeof v === 'string' ? v : secrets[v.secret]]))};
}

/**
 * Returns the exit code.
 * @param {object} options
 * @param {{config: any, secrets?: Record<string, string>}} options.state the stored configuration
 * @param {(method: string, input?: object) => Promise<any>} options.call calls a method of this APP
 * @param {AbortSignal} [options.interrupt] stands for Ctrl+C where the input is not a terminal
 */
export async function authorize({state, call, input = process.stdin, output = process.stdout, terminal = true, env = process.env, interrupt, pollMs = 1000}) {
  // The line editor also lifts the 4096 characters that a terminal takes as one line; addresses can be longer.
  const lines = createInterface({input, output, terminal, prompt: ''});
  const say = text => output.write(text + '\n');
  const stop = new AbortController();
  lines.on('SIGINT', () => stop.abort());
  interrupt?.addEventListener('abort', () => stop.abort(), {once: true});
  try {
    const auth = state?.config?.auth;
    if (!auth) { say('The MCP connection is not configured: set it with mcp.config.set first.'); return 1; }
    if (auth.type === 'command') return await runLogin(state, {lines, output, say, env, signal: stop.signal});
    if (auth.type !== 'oauth') { say(`auth ${auth.type} needs no sign-in.`); return 0; }
    return await runOAuth({call, lines, say, signal: stop.signal, pollMs});
  } finally { lines.close(); }
}

async function runOAuth({call, lines, say, signal, pollMs}) {
  let start, before;
  try {
    before = (await call('mcp.status')).signedInAt;
    start = await call('mcp.authorize.start');
  } catch (e) { say(`Cannot start signing in: ${e.message}`); return 1; }
  say(`Open this address in a browser and sign in:\n\n${start.url}\n`);
  say(start.redirect === 'app' ? 'This terminal continues when the browser returns to the APP. You can also paste the address it returned to.'
    : 'The browser then goes to an address on localhost that does not open. Copy that whole address and paste it here:');
  return new Promise(resolve => {
    let ended = false;
    const end = (code, text) => { if (ended) return; ended = true; clearInterval(timer); if (text) say(text); resolve(code); };
    // One address at a time, in the order in which they were pasted.
    let chain = Promise.resolve();
    lines.on('line', line => {
      if (!line.trim()) return;
      chain = chain.then(async () => {
        if (ended) return;
        try { await call('mcp.authorize.finish', {url: line.trim()}); end(0, 'Signed in.'); } catch (e) {
          if (e.code === 'invalid_url' || e.code === 'invalid_state') say(`${e.message}\nPaste the address again:`); else end(1, e.message);
        }
      });
    });
    lines.on('close', () => end(1, ''));
    signal.addEventListener('abort', () => end(130, ''), {once: true});
    const timer = setInterval(async () => {
      if (Date.now() > Date.parse(start.expiresAt)) { end(1, 'The sign-in has expired. Start it again.'); return; }
      if (start.redirect !== 'app') return;
      const {signedInAt} = await call('mcp.status').catch(() => ({}));
      if (signedInAt && signedInAt !== before) end(0, 'Signed in.');
    }, pollMs);
  });
}

function runLogin(state, {lines, output, say, env, signal}) {
  const {command, args = []} = state.config.auth.login;
  return new Promise(resolve => {
    const child = spawn(command, args, {cwd: state.config.cwd, env: commandEnv(state, env), stdio: ['pipe', 'pipe', 'pipe']});
    for (const s of [child.stdout, child.stderr]) s.on('data', d => output.write(d));
    child.stdin.on('error', () => {});
    lines.on('line', line => {
      // The program waits for the browser on a port of this sandbox, which the user's browser cannot reach.
      if (LOOPBACK.test(line.trim())) fetch(line.trim(), {redirect: 'manual', signal: AbortSignal.timeout(30_000)}).then(r => r.body?.cancel(), () => say('The login program does not listen on this address.'));
      else child.stdin.write(line + '\n');
    });
    signal.addEventListener('abort', () => { child.kill('SIGINT'); setTimeout(() => child.kill('SIGKILL'), 5000).unref(); }, {once: true});
    child.on('error', e => { say(`Cannot run ${command}: ${e.message}`); resolve(1); });
    child.on('close', code => {
      if (signal.aborted) { resolve(130); return; }
      if (code === 0) say('Signed in.');
      resolve(code ?? 1);
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = connectApp();
  const {id} = await app.request('me');
  let state = null;
  try { state = JSON.parse(process.env.MCP_APP_CONFIG); } catch { /* not configured */ }
  const code = await authorize({state, call: (method, input = {}) => app.call(id, method, input)});
  app.close();
  process.exit(code);
}
