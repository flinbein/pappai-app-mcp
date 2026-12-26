// mcp.setup: the setup form as a process of its own for every call.
import { openScreen } from '@flinbein/pappai-tui/screen';
import { connectApp } from '@flinbein/pappai-agent-kit/runtime';

// $1: the APP. The text of the sign-in stays readable until Enter. The program itself says why it failed; the error of
// the call, which only repeats its status, is not shown, every other one is.
const SIGN_IN = '{ err=$(pappai call "$1" mcp.authorize --tty 2>&1 >&3 3>&-); code=$?; } 3>&1; case $err in *"The handler exited with status"*) ;; ?*) printf "%s\\n" "$err" ;; esac; printf "\\nPress Enter to return to the setup. "; read -r _; exit $code';

const app = connectApp();
let screen;
try {
  const {id} = await app.request('me');
  screen = await openScreen();
  const { openSetup } = await import('./app.mjs');
  // What the APP may do and its public address, as of now: the permissions can change while the form is open.
  const access = async () => {
    const allowed = async type => (await app.request('checkPermissions', {action: {type}})).allowed;
    const [network, http, {url}] = await Promise.all([allowed('network'), allowed('http'), app.request('me')]);
    return {network, http, url};
  };
  await openSetup(screen.renderer, {access, id, call: (method, input = {}) => app.call(id, method, input), signIn: () => screen.runOutside('/bin/sh', ['-c', SIGN_IN, 'sh', id]), onExit: screen.close});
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
