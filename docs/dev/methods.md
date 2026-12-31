# Methods of the server

How the tools, resources and prompts of an MCP server become methods, and why so. What they do for callers is in the [README](../../README.md#methods-of-the-server).

| Module | Does |
| --- | --- |
| `catalog.mjs` | The features of the APP for what the server lists |
| `tools.mjs` | `ServerMethods`: calls, errors, the list and its publication |
| `connections.mjs` | Connections of the callers |
| `questions.mjs` | A request that outlives its call because the server asked something |
| `results.mjs`, `file-store.mjs` | The answer as a result, and files without a folder |
| `idle.mjs` | The end of a process without work |

- **Schemas are hints.** `schema.input` holds only the envelope. MCP schemas are 2020-12 with formats and references that pappai's validator may refuse, and one bad schema would refuse the whole `update`. The result is checked by nobody: the tool has done its work, so refusing its answer helps no one. For the same reason the library gets the tool without its `outputSchema`.
- **The envelope is described once.** Its schema stands in every method, so its descriptions are a few words and the rest is in the document `tools`. With 89 tools a sentence there costs an agent thousands of tokens.
- **A shortened answer says so.** In a probe an agent took a `preview` for the whole text and made up the rest.
- **`raw` is a field, not the presence of stdout.** `pappai call` offers an optional stdout whenever it is redirected, and for an agent it always is. An unused stream is opened and ended at once, because pappai waits half a second for one that is never opened.
- **The era decides who shares a connection.** The first connection over HTTP tells it; other callers wait for that one. On stdio the process itself is the session, so it is never shared.
- **A lost connection is not repeated.** The library resumes a stream whose events have IDs. Without them it would wait for ever with an older server, so `limitedFetch` reports the end of the body and the call fails a second later. The same function counts the bytes of an answer.
- **A question ends the call, not the request.** `Flow` keeps the request to the server. Servers of 2026-07-28 end the request themselves and get a new one with the answer; with older ones the handler of `elicitation/create` waits. Older servers do not name the call that a question belongs to: with several in one connection it is cancelled rather than shown to the wrong one.
- **The list is told once.** pappai keeps features added by `update` while the process sleeps, but not over a restart of the APP. A new process compares the `version` of the documents with that of its stored list (`/tmp/pappai-mcp/server.json`) and updates only when they differ. The list is read again after a change of the configuration, a sign-in, `list_changed`, or when a connection opens and the list is ten minutes old.
- **Sleep.** The process ends after a quiet minute. Calls, open connections, `mcp.use`, questions, a sign-in that has begun and HTTP requests keep it: all of them live only in its memory. `handler.sleep` comes first, so that a call in between goes to the next process, and then writes of secrets are awaited.
