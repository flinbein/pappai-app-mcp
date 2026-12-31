// The configuration of one MCP connection. It names secrets and never holds their values.
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';

export const SECRET_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const HEADER = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
// Headers of the transport itself.
const RESERVED = /^(mcp-.*|host|connection|content-.*|transfer-encoding|accept|origin)$/i;

const fail = (path, message) => { throw new MethodError('invalid_config', `${path || 'The configuration'}: ${message}`, {path}); };
const isObject = v => typeof v === 'object' && v !== null && !Array.isArray(v);

function fields(value, path, allowed) {
  if (!isObject(value)) fail(path, 'expected an object');
  for (const k of Object.keys(value)) if (!allowed.includes(k)) fail(`${path}/${k}`, 'unknown field');
  return value;
}
function text(value, path) {
  if (typeof value !== 'string' || !value || value.includes('\0')) fail(path, 'expected a non-empty string');
  return value;
}
function texts(value, path) {
  if (!Array.isArray(value)) fail(path, 'expected a list of strings');
  value.forEach((v, i) => { if (typeof v !== 'string' || v.includes('\0')) fail(`${path}/${i}`, 'expected a string'); });
  return value;
}
function secret(value, path) {
  fields(value, path, ['secret']);
  if (typeof value.secret !== 'string' || !SECRET_NAME.test(value.secret)) fail(`${path}/secret`, 'expected a name of letters, digits, _ and - (up to 64)');
  return value;
}
function url(value, path, {local = true} = {}) {
  let u;
  try { u = new URL(text(value, path)); } catch (e) { if (e instanceof MethodError) throw e; fail(path, 'expected a URL'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(local && u.protocol === 'http:' && loopback)) fail(path, 'expected an https URL (http only for localhost)');
  if (u.username || u.password) fail(path, 'a URL must not carry a user name or password; use auth');
  return value;
}

/** Checks the rules for tools: {readOnly?, allow?, deny?}; the lists hold names where * stands for any characters. */
export function validateTools(value, path = '/tools') {
  fields(value, path, ['readOnly', 'allow', 'deny']);
  if (value.readOnly !== undefined && typeof value.readOnly !== 'boolean') fail(`${path}/readOnly`, 'expected true or false');
  for (const k of ['allow', 'deny']) if (value[k] !== undefined) texts(value[k], `${path}/${k}`);
  return value;
}

function validateAuth(auth, transport) {
  if (!isObject(auth)) fail('/auth', 'expected an object');
  const only = kind => { if (transport !== kind) fail('/auth/type', `${auth.type} works only with ${kind}`); };
  switch (auth.type) {
    case 'none': return fields(auth, '/auth', ['type']);
    case 'bearer':
      only('http'); fields(auth, '/auth', ['type', 'secret']);
      secret({secret: auth.secret}, '/auth');
      return auth;
    case 'headers':
      only('http'); fields(auth, '/auth', ['type', 'headers']);
      if (!isObject(auth.headers) || !Object.keys(auth.headers).length) fail('/auth/headers', 'expected at least one header');
      for (const [name, v] of Object.entries(auth.headers)) {
        if (!HEADER.test(name) || RESERVED.test(name)) fail(`/auth/headers/${name}`, 'not a header that can be set');
        secret(v, `/auth/headers/${name}`);
      }
      return auth;
    case 'oauth':
      only('http'); fields(auth, '/auth', ['type', 'redirect', 'scopes', 'clientId', 'clientSecret', 'redirectUri']);
      if (auth.redirect !== undefined && !['paste', 'app'].includes(auth.redirect)) fail('/auth/redirect', 'expected paste or app');
      if (auth.scopes !== undefined) texts(auth.scopes, '/auth/scopes');
      if (auth.clientId !== undefined) text(auth.clientId, '/auth/clientId');
      if (auth.clientSecret !== undefined) {
        if (auth.clientId === undefined) fail('/auth/clientSecret', 'needs clientId');
        secret(auth.clientSecret, '/auth/clientSecret');
      }
      if (auth.redirectUri !== undefined) url(auth.redirectUri, '/auth/redirectUri');
      return {redirect: 'paste', ...auth};
    case 'command': {
      only('stdio'); fields(auth, '/auth', ['type', 'login']);
      const login = fields(auth.login, '/auth/login', ['command', 'args']);
      text(login.command, '/auth/login/command');
      if (login.args !== undefined) texts(login.args, '/auth/login/args');
      return auth;
    }
    default: return fail('/auth/type', 'expected none, bearer, headers, oauth or command');
  }
}

/** Returns the configuration with its defaults, or throws invalid_config with the path of the wrong field. */
export function validateConfig(value) {
  if (!isObject(value)) fail('', 'expected an object');
  if (value.transport !== 'http' && value.transport !== 'stdio') fail('/transport', 'expected http or stdio');
  const common = ['description', 'transport', 'auth', 'tools', 'expose', 'timeoutMinutes', 'idleMinutes', 'connections', 'questions'];
  if (value.transport === 'http') {
    fields(value, '', [...common, 'url']);
    url(value.url, '/url');
  } else {
    fields(value, '', [...common, 'command', 'args', 'cwd', 'env']);
    text(value.command, '/command');
    if (value.args !== undefined) texts(value.args, '/args');
    if (value.cwd !== undefined && !text(value.cwd, '/cwd').startsWith('/')) fail('/cwd', 'expected an absolute path');
    if (value.env !== undefined) {
      if (!isObject(value.env)) fail('/env', 'expected an object');
      for (const [name, v] of Object.entries(value.env)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) fail(`/env/${name}`, 'not a variable name');
        if (typeof v === 'string') { if (v.includes('\0')) fail(`/env/${name}`, 'expected a string'); } else secret(v, `/env/${name}`);
      }
    }
  }
  if (value.description !== undefined && typeof value.description !== 'string') fail('/description', 'expected a string');
  if (value.tools !== undefined) validateTools(value.tools);
  if (value.expose !== undefined && !['use', 'methods', 'both'].includes(value.expose)) fail('/expose', 'expected use, methods or both');
  for (const [k, max] of [['timeoutMinutes', 1440], ['idleMinutes', 1440], ['connections', 256]])
    if (value[k] !== undefined && !(Number.isInteger(value[k]) && value[k] >= 1 && value[k] <= max)) fail(`/${k}`, `expected a whole number from 1 to ${max}`);
  if (value.questions !== undefined) {
    fields(value.questions, '/questions', ['links', 'forms']);
    for (const k of ['links', 'forms']) if (value.questions[k] !== undefined && typeof value.questions[k] !== 'boolean') fail(`/questions/${k}`, 'expected true or false');
  }
  return {...value, auth: validateAuth(value.auth ?? {type: 'none'}, value.transport)};
}

/** How the methods of the server work, with the defaults: {use, methods, timeoutMs, idleMs, connections, questions: {links, forms}}. */
export function methodOptions(config) {
  const {transport, expose = 'both', timeoutMinutes = 30, idleMinutes = transport === 'stdio' ? 30 : 5, connections = 16, questions = {}} = config ?? {};
  return {use: expose !== 'methods', methods: expose !== 'use', timeoutMs: timeoutMinutes * 60_000, idleMs: idleMinutes * 60_000, connections, questions: {links: true, forms: false, ...questions}};
}

/** The names of the secrets that a valid configuration uses, sorted. */
export function secretNames({auth, env = {}}) {
  const names = [...Object.values(env), ...(auth.type === 'headers' ? Object.values(auth.headers) : []), auth.type === 'bearer' ? auth : null, auth.clientSecret]
    .filter(v => isObject(v)).map(v => v.secret);
  return [...new Set(names)].sort();
}

/** The network of a process is fixed when it starts, hence the restart. */
export const NO_NETWORK = 'The APP has no network: give it the permission {"network": true} and restart it';
