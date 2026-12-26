// The page on the APP's own host where the browser returns with redirect: app. It is public, so it answers one path,
// finishes only a sign-in whose state it knows (oauth.finish) and shows fixed texts.
const page = (title, text) => `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title><h1>${title}</h1><p>${text}</p></html>`;
const HEADERS = {'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'content-security-policy': "default-src 'none'", 'x-content-type-options': 'nosniff'};

/** @param {(input: {url: string}) => Promise<unknown>} finish */
export function callback(finish) {
  return async (req, res) => {
    const reply = (status, body) => res.writeHead(status, HEADERS).end(body);
    if (req.method !== 'GET' || !/^\/oauth\/callback(\?|$)/.test(req.url)) { reply(404, page('Not found', 'There is nothing here.')); return; }
    try {
      await finish({url: `http://app${req.url}`});
      reply(200, page('Signed in', 'The MCP connection is signed in. You can close this page.'));
    } catch {
      reply(400, page('Not signed in', 'The sign-in failed or has expired. Start it again in pappai.'));
    }
  };
}
