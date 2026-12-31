// The APP's manifest: the same for every connection, whatever its configuration.
const string = {type: 'string'};
const strings = {type: 'array', items: string};
const secret = {type: 'object', properties: {secret: {...string, description: 'The name of a secret passed in `secrets`.'}}, required: ['secret']};
const tools = {type: 'object', additionalProperties: false, description: 'A tool must pass every rule that is set; without rules all tools are allowed.', properties: {
  readOnly: {type: 'boolean', description: 'Only the tools that the server marks as read-only.'},
  allow: {...strings, description: 'Only these names; * stands for any characters.'},
  deny: {...strings, description: 'Never these names; * stands for any characters.'}}};
const empty = {type: 'object', additionalProperties: false, properties: {}};
const config = {type: 'object', required: ['transport'], description: 'The connection. It names secrets and never holds their values.', properties: {
  description: {...string, description: 'What the server is for.'},
  transport: {enum: ['http', 'stdio']},
  url: {...string, description: 'http: the address of the server.'},
  command: {...string, description: 'stdio: the program of the server.'},
  args: {...strings, description: 'stdio.'},
  cwd: {...string, description: 'stdio: an absolute path.'},
  env: {type: 'object', description: 'stdio: {NAME: "value"} or {NAME: {"secret": "NAME"}}.', additionalProperties: {anyOf: [string, secret]}},
  auth: {type: 'object', required: ['type'], description: 'How to sign in; none by default. The document `mcp` describes the fields of every type.',
    properties: {type: {enum: ['none', 'bearer', 'headers', 'oauth', 'command']}}},
  tools,
  expose: {enum: ['use', 'methods', 'both'], description: 'How callers reach the server: through mcp.use, through methods such as tools.NAME, or both (default).'},
  timeoutMinutes: {type: 'integer', minimum: 1, maximum: 1440, description: 'How long a method waits for the server; 30 by default.'},
  idleMinutes: {type: 'integer', minimum: 1, maximum: 1440, description: 'How long an unused connection of the methods stays open; 5 by default for http, 30 for stdio.'},
  connections: {type: 'integer', minimum: 1, maximum: 256, description: 'How many connections the methods may open; 16 by default.'},
  questions: {type: 'object', additionalProperties: false, description: 'What the server may ask during a call. The caller answers, so an agent can answer without asking its user.', properties: {
    links: {type: 'boolean', description: 'To open an address; true by default.'}, forms: {type: 'boolean', description: 'To fill in a form or to confirm something; false by default.'}}},
}};

const DOC = `This APP holds one MCP connection: its configuration, its sign-in and its secrets. It is used in two ways; \`expose\` of the configuration can turn one off.

- **Methods.** Every tool of the server is a method: \`tools.NAME\`. Its resources and prompts are \`resources.*\` and \`prompts.*\`. The document \`tools\` describes the calls, once the server is configured.
- **\`mcp.use\`** gives an agent that speaks MCP itself the whole connection.

## Permissions

- To call methods, an agent needs a rule for them: \`{"node": "THIS_APP", "methods": ["tools.**", "mcp.file.get"]}\` for all tools, or only the names it may use. A rule can also limit \`arguments\`: \`{"methods": {"tools.search": {"properties": {"arguments": {"properties": {"project": {"const": "A"}}, "required": ["project"]}}, "required": ["arguments"]}}}\`.
- A profile that gives an agent the connection through \`mcp.use\` needs \`{"node": "THIS_APP", "methods": "mcp.use"}\`. The agent itself needs no permission: the profile lends it the right to call \`mcp.use\`.
- To hold such an agent to a set of tools, the rule fixes the input: \`{"node": "THIS_APP", "methods": {"mcp.use": {"properties": {"tools": {"const": {"allow": ["search_*"]}}}, "required": ["tools"]}}}\`.
- Whoever may call the profile gets this connection through it.
- \`mcp.setup\`, \`mcp.config.set\`, \`mcp.authorize\`, \`mcp.authorize.start\`, \`mcp.authorize.finish\` and \`mcp.logout\` are for the owner of the connection.

## Configuration

The owner sets the connection up with \`mcp.setup\`, a form in a terminal, or with the methods below.

\`mcp.config.set({config, secrets?, baseVersion?})\` replaces the configuration. \`secrets\` is \`{NAME: "value"}\`, or \`null\` to delete one; the names it leaves out keep their values. Open connections close and agents reconnect.

| \`auth.type\` | Transport | Fields |
| --- | --- | --- |
| \`none\` | any | |
| \`bearer\` | http | \`secret\`: the name of the secret with the token |
| \`headers\` | http | \`headers: {NAME: {"secret": "NAME"}}\` |
| \`oauth\` | http | \`redirect\`: \`paste\` (default) or \`app\`; \`scopes\`, \`clientId\`, \`clientSecret: {"secret": "NAME"}\`, \`redirectUri\` |
| \`command\` | stdio | \`login: {command, args?}\`: a program that signs in and keeps its files itself |

With \`oauth\`, sign in with \`mcp.authorize\` in a terminal, or with \`mcp.authorize.start\` and \`mcp.authorize.finish\`. \`paste\` returns the browser to an address on localhost that need not open: pass the address itself. \`app\` returns it to this APP's own host, which needs the permission \`{"http": true}\`, or a \`redirectUri\`.

A stdio server runs inside this APP: it sees the files and the network of this APP, not the folder of the agent's session, and is trusted like the APP itself.

A server may ask something in the middle of a method (\`input_required\`). \`questions\` says what it may ask: \`links\` to open (on by default) and \`forms\` to fill in or confirm (off by default). The caller answers, so with \`forms\` an agent can answer for its user. \`mcp.use\` does not pass questions on.`;

/**
 * @param {string} root the absolute path of this package
 * @param {string} node the path of Node
 */
export function manifest(root, node) {
  const run = file => ({command: node, args: [`${root}/src/${file}`]});
  const method = (description, extra = {}, handler = 'main') => ({type: 'method', handler, description, ...extra, schema: {input: empty, ...extra.schema}});
  const stored = name => ({$: `secret.${name}`, default: ''});
  return {
    handlers: {
      main: {run: {...run('main.mjs'), stdin: {$json: {config: stored('config'), oauth: stored('oauth')}}}, persistent: true, autorun: true, http: true, concurrency: 256},
      terminal: {run: {...run('authorize.mjs'), env: {MCP_APP_CONFIG: stored('config')}}, timeoutMs: null},
      // Gets no secret: it works through the methods of the APP.
      setup: {run: {command: node, args: ['--experimental-ffi', '--no-warnings', `${root}/src/setup/main.mjs`]}, timeoutMs: null},
    },
    features: {
      mcp: {type: 'document', description: 'An MCP connection for agents: permissions, configuration and sign-in.', doc: DOC},
      'mcp.use': method('Connect to the MCP server: JSON-RPC lines on stdin and stdout.', {streams: {stdin: 'required', stdout: 'required'}, timeoutMs: null,
        schema: {input: {type: 'object', additionalProperties: false, properties: {tools}}}}),
      'mcp.file.get': method('Take a file that an answer of the server left behind, in `out` or from stdout.', {readOnly: true, streams: {stdout: 'optional'}, lease: 'The folder of `out`, to write.',
        schema: {input: {type: 'object', additionalProperties: false, required: ['file'], properties: {file: {...string, description: 'The ID in the answer. A file waits for one hour, for the lease or the node that made the call.'}, out: {...string, pattern: '^/', description: 'A folder, as an absolute path. No file in it is replaced.'}}}}}),
      'mcp.status': method('Read the state of the connection and its sign-in.', {readOnly: true}),
      'mcp.tools': method('List the tools that the configuration allows.', {readOnly: true,
        schema: {input: {type: 'object', additionalProperties: false, properties: {all: {type: 'boolean', description: 'Also list the tools that the configuration hides, with `allowed` for each.'}}}}}),
      'mcp.test': method('Connect to the server and count its tools.'),
      'mcp.setup': method('Set up the connection in a terminal: server, sign-in, tools and a test.', {streams: {terminal: 'required'}, timeoutMs: null}, 'setup'),
      'mcp.authorize': method('Sign in from a terminal.', {streams: {terminal: 'required'}, timeoutMs: null}, 'terminal'),
      'mcp.authorize.start': method('Start signing in: returns the address to open in a browser.'),
      'mcp.authorize.finish': method('Finish signing in with the address the browser returned to.',
        {schema: {input: {type: 'object', additionalProperties: false, required: ['url'], properties: {url: {...string, writeOnly: true}}}}}),
      'mcp.logout': method('Forget the sign-in and revoke it on the server.'),
      'mcp.config.get': method('Read the configuration, without the values of its secrets.', {readOnly: true}),
      'mcp.config.set': method('Replace the configuration.', {schema: {input: {type: 'object', additionalProperties: false, required: ['config'], properties: {
        config, secrets: {type: 'object', writeOnly: true, description: '{NAME: value}, null deletes; names left out keep their values.', additionalProperties: {type: ['string', 'null']}},
        baseVersion: {type: 'integer', minimum: 0}}}}}),
      'mcp.status.changed': {type: 'event', description: 'The sign-in or the configuration changed.', schema: {data: {type: 'object', properties: {auth: string}}}},
    },
  };
}
