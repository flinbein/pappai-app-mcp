// mcp.setup: the setup form as a process of its own for every call.
import { openScreen } from '@flinbein/pappai-tui/screen';
import { connectApp } from '@flinbein/pappai-agent-kit/runtime';

// $1: the APP. The text of the sign-in stays readable until Enter.
const SIGN_IN = 'pappai call "$1" mcp.authorize --tty; code=$?; printf "\\nPress Enter to return to the setup. "; read -r _; exit $code';

const app = connectApp();
let screen;
try {
  const {id} = await app.request('me');
  screen = await openScreen();
  const { openSetup } = await import('./app.mjs');
  await openSetup(screen.renderer, {id, call: (method, input = {}) => app.call(id, method, input), signIn: () => screen.runOutside('/bin/sh', ['-c', SIGN_IN, 'sh', id]), onExit: screen.close});
  await screen.closed;
} catch (e) {
  // The message must come after the screen: it goes away with everything on it.
  screen?.close();
  await screen?.closed.catch(() => {});
  process.stderr.write(`Cannot open the setup: ${e.message}\n`);
  process.exitCode = 1;
}
app.close();
process.exit();
