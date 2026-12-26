// A protected MCP server with its authorization server: metadata, registration, PKCE, rotation, revocation.
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { httpServer } from './mcp.mjs';

export async function oauthServer(t, {registration = true, expiresIn = 3600, methods = ['none', 'client_secret_post'], era = 'legacy'} = {}) {
  const stats = {registered: [], authorized: [], refreshes: 0, revoked: [], tokenRequests: []};
  const state = {access: new Set(), refresh: null, code: null, down: false, revokeStatus: 200};
  let issuer;
  const as = createServer(async (req, res) => {
    const url = new URL(req.url, issuer);
    let body = '';
    for await (const d of req) body += d;
    const json = (status, value) => res.writeHead(status, {'content-type': 'application/json'}).end(JSON.stringify(value));
    if (url.pathname === '/.well-known/oauth-authorization-server') return json(200, {issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`,
      revocation_endpoint: `${issuer}/revoke`, ...(registration ? {registration_endpoint: `${issuer}/register`} : {}), response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: methods, authorization_response_iss_parameter_supported: true});
    if (url.pathname === '/register') {
      const client = {...JSON.parse(body), client_id: `client-${stats.registered.length + 1}`, ...(methods.includes('none') ? {} : {client_secret: 'issued-secret'})};
      stats.registered.push(client);
      return json(201, client);
    }
    if (state.down) { req.socket.destroy(); return; }
    const form = new URLSearchParams(body);
    if (url.pathname === '/revoke') { stats.revoked.push(form.get('token')); res.writeHead(state.revokeStatus).end(); return; }
    if (url.pathname === '/token') {
      stats.tokenRequests.push(Object.fromEntries(form));
      if (state.error) return json(401, {error: state.error});
      if (form.get('grant_type') === 'authorization_code') {
        const c = state.code;
        const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
        if (!c || form.get('code') !== c.code || challenge !== c.challenge || form.get('redirect_uri') !== c.redirect) return json(400, {error: 'invalid_grant'});
        state.code = null;
      } else {
        stats.refreshes++;
        await new Promise(r => setTimeout(r, 30));
        if (form.get('refresh_token') !== state.refresh) return json(400, {error: 'invalid_grant'});
      }
      state.access.clear();
      const token = `at-${randomUUID()}`;
      state.access.add(token);
      state.refresh = `rt-${randomUUID()}`;
      return json(200, {access_token: token, refresh_token: state.refresh, token_type: 'Bearer', expires_in: expiresIn, scope: 'read'});
    }
    json(404, {});
  });
  await new Promise(r => as.listen(0, '127.0.0.1', r));
  t.after(() => { as.closeAllConnections(); as.close(); });
  issuer = `http://127.0.0.1:${as.address().port}`;
  const mcp = await httpServer(t, era, {guard: (req, res) => {
    const base = `http://${req.headers.host}`;
    if (req.url.startsWith('/.well-known/oauth-protected-resource')) {
      res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({resource: `${base}/mcp`, authorization_servers: [issuer], scopes_supported: ['read', 'write']}));
      return false;
    }
    if (state.access.has(req.headers.authorization?.slice(7))) return true;
    res.writeHead(401, {'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="read"`}).end();
    return false;
  }});
  /** What the browser does: the user agrees and is sent back. */
  const agree = (address, extra = {}) => {
    const q = new URL(address).searchParams;
    stats.authorized.push(Object.fromEntries(q));
    state.code = {code: randomUUID(), challenge: q.get('code_challenge'), redirect: q.get('redirect_uri')};
    const back = new URL(q.get('redirect_uri'));
    for (const [k, v] of Object.entries({code: state.code.code, state: q.get('state'), iss: issuer, ...extra})) if (v !== null) back.searchParams.set(k, v);
    return back.href;
  };
  return {url: mcp.url, issuer, stats, state, agree, mcp: mcp.stats};
}
