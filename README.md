# pappai-app-mcp

A [pappai](https://github.com/flinbein/pappai) APP that holds one MCP connection, over HTTP or stdio, together with its sign-in. Its tools, resources and prompts become methods of the APP, and agents that speak MCP can take the whole connection with `mcp.use`. Nobody sees its tokens. Use one APP for each connection: every APP has its own sandbox, secrets and network permission.

## Install

The package needs Node 26.4 or later inside pappai. Install it once in a folder of the workspace, for example `/workspace/pkgs`:

```sh
npm install --prefix /workspace/pkgs @flinbein/pappai-app-mcp
```

Create an APP that can read this folder, and give it the permission `{"network": true}` if the server is remote (restart the APP if you add it later). Then configure and start it:

```sh
pappai setup APP -- node /workspace/pkgs/node_modules/@flinbein/pappai-app-mcp/bin/setup.mjs
pappai call APP '$.lifecycle.start'
```

To update, install the new version, run `setup.mjs` again and restart the APP. The configuration and the sign-in stay: they are secrets of the APP. For the same reason a clone of the APP starts without them.

## Set up in a terminal

```sh
pappai call APP mcp.setup --tty
```

The same form opens in the terminal of the panel. It sets the server, the sign-in, the variables, the allowed tools and the ways to use them, signs in, and tests the connection. Tab and Shift+Tab move, PgUp and PgDn scroll, Enter opens, Ctrl+S saves, Ctrl+C quits; the mouse works too.

- Values of secrets are shown as dots while they are typed and never after they are saved: a stored one can only be replaced.
- Saving closes the open connections, and agents reconnect. A changed address or sign-in method forgets the current sign-in.
- **Sign in** leaves the form for the plain terminal, where the address can be selected and copied whole, and then comes back.
- The form warns when an HTTP server is chosen and the APP has no `network` permission, or got it after its start and must be restarted. A restart closes the form.
- If somebody else changed the configuration in the meantime, the form asks which version to keep.

## Configure without a terminal

```sh
pappai call APP mcp.config.set @connection.json
pappai call APP mcp.test
```

```json
{"config": {"transport": "http", "url": "https://mcp.example.com/mcp", "auth": {"type": "bearer", "secret": "TOKEN"}}, "secrets": {"TOKEN": "…"}}
```

Keep the values in a file, not in the command: arguments are visible in the list of processes and stay in the shell's history. Delete the file afterwards.

The panel shows the same method as a form. `secrets` holds the values and the configuration only their names; names that a later call leaves out keep their values, and `null` deletes one. `mcp.config.get` shows which secrets are set.

| `transport` | Fields |
| --- | --- |
| `http` | `url` (https, or http on localhost) |
| `stdio` | `command`, `args`, `cwd`, `env: {NAME: "value"` or `{"secret": "NAME"}}` |

| `auth.type` | For | Fields |
| --- | --- | --- |
| `none` | both | |
| `bearer` | http | `secret` |
| `headers` | http | `headers: {NAME: {"secret": "NAME"}}` |
| `oauth` | http | `redirect` (`paste` or `app`), `scopes`, `clientId`, `clientSecret: {"secret": "NAME"}`, `redirectUri` |
| `command` | stdio | `login: {command, args}` |

`tools: {readOnly, allow, deny}` limits the tools for everyone. A tool must pass every rule that is set:

- `readOnly: true` takes only the tools that the server marks as read-only (`readOnlyHint`), also those it adds later. The mark is the server's own word, and such a tool can still read private data.
- `allow` takes only the names in the list and `deny` never those in it; `*` stands for any characters.

The form offers all tools, only the read-only ones, or tools ticked by hand (`allow` with their names). It shows other rules and keeps them until another choice replaces them.

Under such rules only the names that the server lists can be called (see `mcp.tools`; with `{"all": true}` it also lists the hidden ones), so another spelling of a denied tool does not pass.

| Field | Meaning |
| --- | --- |
| `expose` | `both` (default), `methods` or `use`: whether callers get the methods below, `mcp.use`, or both |
| `questions` | `{links, forms}`: what the server may ask during a method; by default only links |
| `timeoutMinutes` | the longest call of a method; 30 |
| `idleMinutes` | how long a connection without calls stays open; 5 for http, 30 for stdio |
| `connections` | how many connections the methods may open; 16 |

### Signing in

- **`oauth`**: run `pappai call APP mcp.authorize --tty`, open the address, and paste the address the browser ends up at. That page on `http://localhost:33418/callback` does not open, which is expected. Without a terminal, `mcp.authorize.start` returns the address and `mcp.authorize.finish({url})` takes the one to paste.
- With `redirect: "app"` the browser returns to the APP's own host and nothing is pasted. The APP then needs the permission `{"http": true}`, or a `redirectUri` that leads to its `/oauth/callback`.
- A server that does not register clients itself needs `clientId`. Register a client there with the redirect address above.
- **`command`**: `mcp.authorize` runs the login program in the APP. When the browser ends up at an address on localhost, paste it: the APP passes it to the program. The program keeps its files itself, so give the APP a writable folder and set `HOME` in `env`.

Tokens are refreshed in one place, however many agents are connected. `mcp.status` shows the state of the sign-in, and `mcp.logout` revokes and forgets it.

## Methods of the server

```sh
pappai help APP 'tools.**'
pappai call APP tools.search '{"arguments": {"query": "invoice"}}'
pappai call APP tools.screenshot '{"arguments": {"page": 1}, "out": "/workspace/shots"}' --write /workspace/shots
```

| Method | Input |
| --- | --- |
| `tools.NAME` | `{arguments, out?, raw?, answer?}` |
| `resources.list`, `resources.templates`, `prompts.list` | `{cursor?}` |
| `resources.read` | `{uri, out?, raw?, answer?}` |
| `prompts.get` | `{name, arguments?, out?, raw?, answer?}` |
| `mcp.file.get` | `{file, out?}` |

- `help` of the APP with the features `tools.**` lists the tools; ask for the schema only of those you are about to call.
- The list follows the server, with the filter `tools` applied. The schemas of a tool are in the `hints` of its method. The server, not pappai, checks `arguments`.
- A character that pappai does not take in a name becomes `_`; the description then has the real name.
- The answer is `{content, structured?}`: the blocks of the server in their order. A text that only repeats `structured` is left out.
- An error of the tool is `tool_failed`, with the answer in `data`.

### Files

Images, audio and other binary data are files, never base64 in the answer. `out` names a folder for them, which the call must lend (`--write`); a new folder is made, and no file in it is replaced. A path that does not exist cannot be lent: lend the folder above it. An agent can lend `/tmp` only as far as its own lease covers it.

Without `out` a file gets an ID. `mcp.file.get` takes it for one hour, for the same lease or node; the files of an APP share 256 MiB, and the oldest go first.

An answer over 64 KB is shortened: its longest texts become files with a `preview`, `structured` becomes `structuredFile`, and if that is not enough, the whole answer is one `resultFile`. Its field `shortened` says that parts of it are files. Over 64 MiB the call fails with `result_too_large`.

`raw: true` writes the answer of the server to stdout as it is.

### Questions

A server may ask something before it answers. The method then fails with `input_required` and `data: {id, mode, message, schema | url}`. Repeat the same call with `answer: {"id": "…", "action": "accept", "content": {…}}`, or `decline` or `cancel`; the server goes on where it stopped. A question waits for 15 minutes.

Whoever calls also answers: with `questions.forms` on, an agent can confirm something in place of its user. Older servers do not tell which call a question belongs to, so while several calls of one caller run, their questions are cancelled.

### Connections

A server of 2026-07-28 over HTTP gets one connection for all callers. Any other server gets one for every caller (a lease or a node, with its connection tag), because it may remember things between calls. When it ends after `idleMinutes`, this memory is gone.

After `timeout` or `mcp_unavailable` a tool may have done its work: the APP never repeats a call. A minute after the last call, connection and question the process of the APP ends; the next call starts it again.

## Permissions

| Who | Rule |
| --- | --- |
| An agent or a user that calls methods | `{"node": "APP", "methods": ["tools.**", "mcp.file.get"]}` |
| The same, held to some arguments | `{"node": "APP", "methods": {"tools.search": {"properties": {"arguments": {"properties": {"project": {"const": "A"}}, "required": ["project"]}}, "required": ["arguments"]}}}` |
| A profile that gives agents `mcp.use` | `{"node": "APP", "methods": "mcp.use"}` |
| Such a profile, held to some tools | `{"node": "APP", "methods": {"mcp.use": {"properties": {"tools": {"const": {"allow": ["search_*"]}}}, "required": ["tools"]}}}` |
| The owner of the connection | `{"node": "APP", "methods": "mcp.**"}` |

A dot in the name of a tool divides the name of its method, so use `tools.**` for all of them. For `mcp.use` the agent itself needs no rule: the profile lends it the call with a lease. Whoever may start an agent of a profile gets the connections of that profile.

## Connect an agent with mcp.use

Agents start MCP servers as local programs. Use the bridge of [pappai-agent-kit](https://github.com/flinbein/pappai-agent-kit), which also reconnects after a restart or a new configuration:

```sh
pappai-mcp-bridge --node APP --lease LEASE --tools '{"allow": ["search_*"]}'
```

## Limits

- `tools` limits tools only. Resources, prompts and completions of the server stay available to everyone who may call `mcp.use`, and `resources.*` and `prompts.*` to those with a rule for them.
- Secrets are removed from errors, not from results: a tool that prints its environment or its headers shows them to the agent.
- After a reconnection the bridge does not repeat `resources/subscribe` or `logging/setLevel`; an agent that needs them sends them again.
- A stdio server runs inside the APP. It sees the files and the network of the APP, not the folder of the agent's session, and it is trusted like the APP itself.
- Sampling and roots are not supported. `mcp.use` passes no questions of the server on. Methods have no progress, resource subscriptions, completions or tasks.
- Servers of both protocol generations work: `initialize` (up to 2025-11-25) and 2026-07-28. With the latter an agent learns of a changed list of tools only when it connects again, and the methods follow within ten minutes of use.
- The configuration with its secrets must fit in 64 KiB.

## Develop

[Decisions behind the methods](docs/dev/methods.md).

`npm test` runs the tests with local servers. `sh test/linux/run.sh PAPPAI_SOURCE` installs the packages in the controller's image and tests them in the real sandbox; it needs Docker, with `pappai-agent-kit` and `pappai-tui` next to this folder.
