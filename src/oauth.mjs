// Signing in to an MCP server: discovery, registration, the authorization code with PKCE, refresh and revocation.
import { randomBytes } from 'node:crypto';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { discoverOAuthServerInfo, exchangeAuthorization, extractWWWAuthenticateParams, OAuthError, refreshAuthorization, registerClient, selectResourceURL,
  startAuthorization, UnauthorizedError } from '@modelcontextprotocol/client';

/** Where the browser returns with redirect: paste. Nothing listens there: the user copies the address. */
export const PASTE_URI = 'http://localhost:33418/callback';
const PENDING_MS = 600_000;
const EARLY_MS = 60_000;
// A token this fresh that the server still refuses is not helped by another refresh.
const FRESH_MS = 10_000;
const METADATA = ['issuer', 'authorization_endpoint', 'token_endpoint', 'revocation_endpoint', 'response_types_supported', 'token_endpoint_auth_methods_supported', 'authorization_response_iss_parameter_supported'];
const pick = (value, keys) => Object.fromEntries(keys.filter(k => value?.[k] !== undefined).map(k => [k, value[k]]));

export class OAuth {
  #store; #now; #pending = null; #refreshing = null; #logouts = 0; #onChange;

  constructor(store, {now = Date.now, onChange = () => {}} = {}) {
    this.#store = store;
    this.#now = now;
    this.#onChange = onChange;
  }

  #expiresAt(o = this.#store.oauth) { return o?.tokens?.expires_in ? o.obtainedAt + o.tokens.expires_in * 1000 : null; }

  /** Whether a sign-in has begun and may still be finished: it lives in this process only. */
  get pending() { return !!this.#pending && this.#now() < this.#pending.expires; }

  /** ok, missing (never signed in) or expired (only a new sign-in helps). */
  get state() {
    const o = this.#store.oauth;
    if (!o?.tokens) return o?.expired ? 'expired' : 'missing';
    const at = this.#expiresAt();
    return at !== null && at <= this.#now() && !o.tokens.refresh_token ? 'expired' : 'ok';
  }

  /** {expiresAt?, signedInAt?, account?} for mcp.status. */
  get details() {
    const o = this.#store.oauth;
    if (!o?.tokens) return {};
    let claims = {};
    try { claims = JSON.parse(Buffer.from(o.tokens.id_token.split('.')[1], 'base64url')); } catch { /* no ID token */ }
    const account = claims.email ?? claims.preferred_username;
    const at = this.#expiresAt();
    return {signedInAt: new Date(o.signedInAt).toISOString(), ...(at && !o.tokens.refresh_token ? {expiresAt: new Date(at).toISOString()} : {}), ...(typeof account === 'string' ? {account} : {})};
  }

  async start({redirectUri}) {
    const {config, version} = this.#store;
    const {auth, url} = config;
    let info, scope, resource, client;
    try {
      // The server's own refusal names its metadata and the scope it wants.
      const refusal = await fetch(url, {method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(30_000), headers: {'content-type': 'application/json', accept: 'application/json, text/event-stream'},
        body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'ping'})});
      const challenge = refusal.status === 401 ? extractWWWAuthenticateParams(refusal) : {};
      await refusal.body?.cancel();
      info = await discoverOAuthServerInfo(url, {resourceMetadataUrl: challenge.resourceMetadataUrl});
      resource = (await selectResourceURL(url, {}, info.resourceMetadata))?.href;
      scope = auth.scopes?.join(' ') ?? challenge.scope ?? info.resourceMetadata?.scopes_supported?.join(' ');
      if (!auth.scopes && scope && info.authorizationServerMetadata?.scopes_supported?.includes('offline_access') && !scope.split(' ').includes('offline_access')) scope += ' offline_access';
    } catch (e) { throw new MethodError('mcp_unavailable', `Cannot read how to sign in: ${e.message}`); }
    const metadata = info.authorizationServerMetadata;
    const known = this.#store.oauth;
    if (auth.clientId) {
      const secret = auth.clientSecret && this.#store.secret(auth.clientSecret.secret);
      if (auth.clientSecret && secret === undefined) throw new MethodError('auth_missing', `Secrets that are not set: ${auth.clientSecret.secret}`);
      client = {client_id: auth.clientId, ...(secret ? {client_secret: secret} : {})};
    } else if (known?.client && known.serverUrl === String(info.authorizationServerUrl) && known.redirectUri === redirectUri) client = known.client;
    else {
      if (metadata && !metadata.registration_endpoint) throw new MethodError('client_id_required', `The server does not register clients itself: register one with the redirect URI ${redirectUri} and set auth.clientId`);
      const methods = metadata?.token_endpoint_auth_methods_supported ?? ['none'];
      const method = methods.includes('none') ? 'none' : ['client_secret_basic', 'client_secret_post'].find(m => methods.includes(m)) ?? 'none';
      try {
        client = await registerClient(info.authorizationServerUrl, {metadata, scope, clientMetadata: {client_name: 'pappai', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: method}});
      } catch (e) { throw new MethodError('authorization_failed', `The server refused to register a client: ${e.message}`); }
    }
    const state = randomBytes(24).toString('base64url');
    const {authorizationUrl, codeVerifier} = await startAuthorization(info.authorizationServerUrl, {metadata, clientInformation: client, redirectUrl: redirectUri, scope, state, resource});
    const expires = this.#now() + PENDING_MS;
    this.#pending = {state, codeVerifier, client, redirectUri, resource, scope, version, expires, serverUrl: String(info.authorizationServerUrl), metadata: metadata && pick(metadata, METADATA)};
    return {url: authorizationUrl.href, expiresAt: new Date(expires).toISOString()};
  }

  /** @param {{url: string}} input the address the browser returned to */
  async finish({url}) {
    let query;
    try { query = new URL(String(url).trim()).searchParams; } catch { throw new MethodError('invalid_url', 'Expected the whole address that the browser returned to'); }
    const p = this.#pending;
    if (!p || query.get('state') !== p.state || p.expires <= this.#now() || p.version !== this.#store.version)
      throw new MethodError('invalid_state', 'The address does not belong to the current sign-in; start again');
    this.#pending = null;
    const logouts = this.#logouts;
    if (query.get('error')) throw new MethodError('authorization_denied', `The server refused: ${[query.get('error'), query.get('error_description')].filter(Boolean).join(': ')}`);
    let tokens;
    try {
      tokens = await exchangeAuthorization(p.serverUrl, {metadata: p.metadata, clientInformation: p.client, authorizationCode: query.get('code') ?? '', iss: query.get('iss') ?? undefined,
        codeVerifier: p.codeVerifier, redirectUri: p.redirectUri, resource: p.resource});
    } catch (e) { throw new MethodError('authorization_failed', `The server did not accept the sign-in: ${e.message}`); }
    const now = this.#now();
    const signedIn = {v: 1, serverUrl: p.serverUrl, metadata: p.metadata, resource: p.resource, redirectUri: p.redirectUri, client: p.client, tokens, obtainedAt: now, signedInAt: now};
    // Tokens go only to the server they were issued for, and a logout meanwhile wins.
    if (!await this.#store.setOauth(signedIn, () => p.version === this.#store.version && logouts === this.#logouts)) {
      await this.#revoke(signedIn);
      throw new MethodError('invalid_state', 'The configuration changed or the sign-in was forgotten meanwhile; start again');
    }
    this.#onChange();
    return {auth: this.state};
  }

  // AuthProvider: the transport asks before every request and after a 401, and then repeats the request once.
  async token() {
    const at = this.#expiresAt();
    if (at !== null && at - this.#now() < Math.min(EARLY_MS, (at - this.#store.oauth.obtainedAt) / 2) && this.#store.oauth.tokens.refresh_token) {
      try { await this.#refresh(); } catch (e) { if (at <= this.#now()) throw e; }
    }
    return this.#store.oauth?.tokens?.access_token;
  }

  async onUnauthorized() {
    const o = this.#store.oauth;
    if (!o?.tokens?.refresh_token) throw new UnauthorizedError('Signing in is required');
    if (!this.#refreshing && this.#now() - o.obtainedAt < FRESH_MS) return;
    await this.#refresh();
  }

  // Servers rotate refresh tokens and may revoke the login when an old one comes again: one refresh at a time.
  #refresh() {
    return this.#refreshing ??= this.#doRefresh().finally(() => { this.#refreshing = null; });
  }

  async #doRefresh() {
    const o = this.#store.oauth;
    let tokens;
    try {
      tokens = await refreshAuthorization(o.serverUrl, {metadata: o.metadata, clientInformation: o.client, refreshToken: o.tokens.refresh_token, resource: o.resource,
        fetchFn: (u, init) => fetch(u, {...init, signal: AbortSignal.timeout(30_000)})});
    } catch (e) {
      if (!(e instanceof OAuthError) || !['invalid_grant', 'invalid_client', 'unauthorized_client'].includes(e.code)) throw e;
      // The server may have forgotten the client too: the next sign-in registers another.
      await this.#store.setOauth({v: 1, expired: true}, () => o === this.#store.oauth);
      this.#onChange();
      throw new UnauthorizedError('The sign-in has expired');
    }
    // Stored before it is used; a logout or a new configuration meanwhile wins.
    const next = {...o, tokens: {...tokens, id_token: tokens.id_token ?? o.tokens.id_token}, obtainedAt: this.#now()};
    if (!await this.#store.setOauth(next, () => o === this.#store.oauth)) await this.#revoke(next);
  }

  async logout() {
    this.#pending = null;
    this.#logouts++;
    const o = await this.#store.takeOauth();
    if (o) this.#onChange();
    return {revoked: await this.#revoke(o)};
  }

  /** Whether the server confirmed it; the tokens are forgotten here in any case. */
  async #revoke(o) {
    const token = o?.tokens?.refresh_token ?? o?.tokens?.access_token;
    if (!token || !o.metadata?.revocation_endpoint) return false;
    const body = new URLSearchParams({token, token_type_hint: o.tokens.refresh_token ? 'refresh_token' : 'access_token', client_id: o.client.client_id, ...(o.client.client_secret ? {client_secret: o.client.client_secret} : {})});
    try { return (await fetch(o.metadata.revocation_endpoint, {method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(5000)})).ok; } catch { return false; }
  }
}
