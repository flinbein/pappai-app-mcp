// The form of a connection without a screen: what is typed for every transport and sign-in, the configuration it stands
// for, and the field that an error of the configuration belongs to.

/** Items as lines of a text field. \n is a line break inside an item, "" an empty item; \\ is needed only before these. */
export const toLine = text => text.replace(/\\(?=[\\nr\n\r])/g, '\\\\').replace(/\n/g, '\\n').replace(/\r/g, '\\r');
export const fromLine = line => line.replace(/\\([\\nr])/g, (_, c) => ({n: '\n', r: '\r'})[c] ?? c);
export const toLines = list => list.map(item => {
  const line = toLine(item);
  return line === '' ? '""' : /^\\*""$/.test(line) ? '\\' + line : line;
}).join('\n');
export const fromLines = text => text.split('\n').filter(Boolean).map(line => line === '""' ? ''
  : fromLine(/^\\+""$/.test(line) ? line.slice(1) : line));

/**
 * A secret in the form: `secretName` is its name in the stored configuration, `set` whether it has a value there,
 * `value` a new one. The stored value itself never comes here.
 * @typedef {{secretName?: string, set?: boolean, value: string}} Secret
 *
 * @param {any} config the stored configuration or null
 * @param {{name: string, set: boolean}[]} secrets
 */
export function toDraft(config, secrets = []) {
  const c = config ?? {transport: 'http', auth: {type: 'none'}}, a = c.auth;
  const isSet = new Map(secrets.map(s => [s.name, s.set]));
  const secret = name => (name === undefined ? {value: ''} : {secretName: name, set: isSet.get(name) ?? false, value: ''});
  return {
    origin: config, storedNames: secrets.map(s => s.name),
    transport: c.transport, url: c.url ?? '', command: c.command ?? '', args: toLines(c.args ?? []), cwd: c.cwd ?? '', description: c.description ?? '',
    env: Object.entries(c.env ?? {}).map(([name, v]) => (typeof v === 'string' ? {name, value: v, isSecret: false} : {name, isSecret: true, ...secret(v.secret)})),
    auth: {http: c.transport === 'http' ? a.type : 'none', stdio: c.transport === 'stdio' ? a.type : 'none'},
    token: secret(a.type === 'bearer' ? a.secret : undefined),
    headers: a.type === 'headers' ? Object.entries(a.headers).map(([name, v]) => ({name, ...secret(v.secret)})) : [{name: '', value: ''}],
    oauth: {redirect: a.redirect ?? 'paste', scopes: toLines(a.scopes ?? []), clientId: a.clientId ?? '', clientSecret: secret(a.clientSecret?.secret), redirectUri: a.redirectUri ?? ''},
    login: {command: a.login?.command ?? '', args: toLines(a.login?.args ?? [])},
    tools: toolsDraft(c.tools),
    access: {expose: c.expose ?? 'both', timeoutMinutes: String(c.timeoutMinutes ?? ''), idleMinutes: String(c.idleMinutes ?? ''), connections: String(c.connections ?? ''), links: c.questions?.links ?? true, forms: c.questions?.forms ?? false},
  };
}

/**
 * The rules for tools as a choice. The form cannot edit every rule: 'custom' keeps the stored ones as they are.
 * `selected` are the names ticked by hand, null until there was a list to tick them in.
 */
function toolsDraft(rules = {}) {
  const {readOnly, allow, deny} = rules;
  const mode = deny?.length || (allow && (readOnly || allow.some(name => name.includes('*')))) ? 'custom' : allow ? 'selected' : readOnly ? 'readOnly' : 'all';
  return {mode, rules, selected: mode === 'selected' ? [...allow] : null};
}

/**
 * @returns {{config: any, secrets: Record<string, string>, problems: {page: string, key: string, message: string}[]}}
 * `secrets` holds only new values; `problems` are the rows that a configuration cannot express
 */
export function fromDraft(draft) {
  const {origin} = draft, problems = [], secrets = {};
  // A new secret must not take the name of a stored one: it would get its value.
  const taken = new Set([...draft.storedNames, ...[draft.token, draft.oauth.clientSecret, ...draft.env, ...draft.headers].map(s => s.secretName)]);
  // A new value is for its row only, also where two rows shared one secret.
  const names = [...draft.env, ...draft.headers].map(s => s.secretName).filter(Boolean);
  const shared = secret => names.filter(n => n === secret.secretName).length > 1;
  const name = (secret, wish) => {
    let result = secret.value && shared(secret) ? undefined : secret.secretName;
    if (result === undefined) {
      const base = wish.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60) || 'SECRET';
      result = base;
      for (let i = 2; taken.has(result); i++) result = `${base}_${i}`;
      taken.add(result);
    }
    if (secret.value) secrets[result] = secret.value;
    return result;
  };
  const rows = (list, page, prefix, toValue) => {
    const seen = new Set(), entries = [];
    list.forEach((row, i) => {
      const problem = message => problems.push({page, key: `${prefix}:${i}:name`, message});
      if (!row.name) { if (row.value || row.secretName) problem('Enter a name'); return; }
      if (seen.has(row.name)) { problem('This name is used twice'); return; }
      seen.add(row.name);
      entries.push([row.name, toValue(row)]);
    });
    return Object.fromEntries(entries);
  };
  // An optional field that is empty is left out, or stays as empty as it was stored.
  const optional = (key, value, stored) => {
    const empty = v => v === '' || (typeof v === 'object' && !Object.keys(v).length);
    if (!empty(value)) return {[key]: value};
    return stored?.[key] !== undefined && empty(stored[key]) ? {[key]: stored[key]} : {};
  };

  const common = optional('description', draft.description, origin);
  const {mode, rules, selected} = draft.tools;
  if (mode === 'selected' && !selected) problems.push({page: 'tools', key: 'mode', message: 'The list of the server has not been read: there is nothing to choose from yet'});
  Object.assign(common, optional('tools', {all: {}, readOnly: {readOnly: true}, selected: {allow: selected ?? []}, custom: rules}[mode], origin));
  const {access} = draft;
  // What stands at its default is left out, unless it was stored so.
  if (access.expose !== 'both' || origin?.expose) common.expose = access.expose;
  for (const key of ['timeoutMinutes', 'idleMinutes', 'connections']) if (access[key].trim()) {
    const number = Number(access[key]);
    if (Number.isInteger(number) && number >= 1) common[key] = number; else problems.push({page: 'access', key, message: 'Enter a whole number, or nothing for the default'});
  }
  const questions = Object.fromEntries(Object.entries({links: true, forms: false}).filter(([k, standard]) => access[k] !== standard || origin?.questions?.[k] !== undefined).map(([k]) => [k, access[k]]));
  if (Object.keys(questions).length || origin?.questions) common.questions = questions;

  const type = draft.auth[draft.transport], stored = origin?.auth?.type === type ? origin.auth : undefined;
  const auth = {
    none: () => ({}),
    bearer: () => ({secret: name(draft.token, 'TOKEN')}),
    headers: () => ({headers: rows(draft.headers, 'auth', 'header', row => ({secret: name(row, row.name)}))}),
    oauth: () => {
      const {redirect, scopes, clientId, clientSecret, redirectUri} = draft.oauth;
      if (clientSecret.value && !clientId) problems.push({page: 'auth', key: 'clientId', message: 'A client secret needs a client ID'});
      return {redirect, ...optional('scopes', fromLines(scopes), stored), ...(clientId ? {clientId} : {}),
        ...(clientId && (clientSecret.secretName || clientSecret.value) ? {clientSecret: {secret: name(clientSecret, 'CLIENT_SECRET')}} : {}), ...(redirectUri ? {redirectUri} : {})};
    },
    command: () => ({login: {command: draft.login.command, ...optional('args', fromLines(draft.login.args), stored?.login)}}),
  }[type];
  const config = draft.transport === 'http' ? {transport: 'http', url: draft.url, ...common, auth: {type, ...auth()}} : {
    transport: 'stdio', command: draft.command, ...common, ...optional('args', fromLines(draft.args), origin), ...(draft.cwd ? {cwd: draft.cwd} : {}),
    ...optional('env', rows(draft.env, 'connection', 'env', row => (row.isSecret ? {secret: name(row, row.name)} : row.value)), origin),
    auth: {type, ...auth()},
  };
  return {config, secrets, problems};
}

/** The page and the field for the `path` of an invalid_config error. */
export function fieldOf(path, draft) {
  const [, top, second, third] = path.split('/');
  // Names in a path are not escaped: compare whole ones.
  const row = (list, prefix, base) => {
    const i = list.findIndex(r => r.name && (path === `${base}/${r.name}` || path === `${base}/${r.name}/secret`));
    return i < 0 ? `${prefix}:add` : `${prefix}:${i}:name`;
  };
  if (top === 'env') return {page: 'connection', key: row(draft.env, 'env', '/env')};
  if (['expose', 'timeoutMinutes', 'idleMinutes', 'connections'].includes(top)) return {page: 'access', key: top};
  if (top === 'questions') return {page: 'access', key: second ?? 'links'};
  if (top === 'tools') return {page: 'tools', key: 'mode'};
  if (top === 'auth') {
    if (second === 'headers') return {page: 'auth', key: row(draft.headers, 'header', '/auth/headers')};
    if (second === 'login') return {page: 'auth', key: third === 'args' ? 'loginArgs' : 'login'};
    return {page: 'auth', key: {secret: 'token', scopes: 'scopes', clientId: 'clientId', clientSecret: 'clientSecret', redirectUri: 'redirectUri'}[second] ?? 'type'};
  }
  if (top === 'secrets') {
    const {config} = fromDraft(draft), uses = v => v?.secret === second;
    const env = draft.env.findIndex(r => uses(config.env?.[r.name]));
    if (env >= 0) return {page: 'connection', key: `env:${env}:value`};
    const header = draft.headers.findIndex(r => uses(config.auth.headers?.[r.name]));
    return {page: 'auth', key: header >= 0 ? `header:${header}:value` : uses(config.auth.clientSecret) ? 'clientSecret' : 'token'};
  }
  return {page: 'connection', key: ['url', 'command', 'args', 'cwd', 'description'].includes(top) ? top : 'transport'};
}
