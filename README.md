# pappai-app-mcp

A [pappai](https://github.com/flinbein/pappai) APP that holds one MCP connection, over HTTP or stdio, together with its sign-in. Agents use it through the method `mcp.use`; they never see its tokens. Use one APP for each connection: every APP has its own sandbox, secrets and network permission.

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

The same form opens in the terminal of the panel. It sets the server, the sign-in, the variables and the allowed tools, signs in, and tests the connection. Tab and Shift+Tab move, PgUp and PgDn scroll, Enter opens, Ctrl+S saves, Ctrl+C quits; the mouse works too.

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

### Signing in

- **`oauth`**: run `pappai call APP mcp.authorize --tty`, open the address, and paste the address the browser ends up at. That page on `http://localhost:33418/callback` does not open, which is expected. Without a terminal, `mcp.authorize.start` returns the address and `mcp.authorize.finish({url})` takes the one to paste.
- With `redirect: "app"` the browser returns to the APP's own host and nothing is pasted. The APP then needs the permission `{"http": true}`, or a `redirectUri` that leads to its `/oauth/callback`.
- A server that does not register clients itself needs `clientId`. Register a client there with the redirect address above.
- **`command`**: `mcp.authorize` runs the login program in the APP. When the browser ends up at an address on localhost, paste it: the APP passes it to the program. The program keeps its files itself, so give the APP a writable folder and set `HOME` in `env`.

Tokens are refreshed in one place, however many agents are connected. `mcp.status` shows the state of the sign-in, and `mcp.logout` revokes and forgets it.

## Permissions

| Who | Rule |
| --- | --- |
| A profile that gives agents this connection | `{"node": "APP", "methods": "mcp.use"}` |
| The same, held to some tools | `{"node": "APP", "methods": {"mcp.use": {"properties": {"tools": {"const": {"allow": ["search_*"]}}}, "required": ["tools"]}}}` |
| The owner of the connection | `{"node": "APP", "methods": "mcp.**"}` |

The agent itself needs no rule: the profile lends it the call with a lease. Whoever may start an agent of a profile gets the connections of that profile.

## Connect an agent

Agents start MCP servers as local programs. Use the bridge of [pappai-agent-kit](https://github.com/flinbein/pappai-agent-kit), which also reconnects after a restart or a new configuration:

```sh
pappai-mcp-bridge --node APP --lease LEASE --tools '{"allow": ["search_*"]}'
```

## Limits

- `tools` limits tools only. Resources, prompts and completions of the server stay available to everyone who may call `mcp.use`.
- Secrets are removed from errors, not from results: a tool that prints its environment or its headers shows them to the agent.
- After a reconnection the bridge does not repeat `resources/subscribe` or `logging/setLevel`; an agent that needs them sends them again.
- A stdio server runs inside the APP. It sees the files and the network of the APP, not the folder of the agent's session, and it is trusted like the APP itself.
- Requests from the server to the user (elicitation), sampling and roots are not supported.
- Servers of both protocol generations work: `initialize` (up to 2025-11-25) and 2026-07-28. With the latter an agent learns of a changed list of tools only when it connects again.
- The configuration with its secrets must fit in 64 KiB.

## Develop

`npm test` runs the tests with local servers. `sh test/linux/run.sh PAPPAI_SOURCE` installs the packages in the controller's image and tests them in the real sandbox; it needs Docker, with `pappai-agent-kit` and `pappai-tui` next to this folder.
