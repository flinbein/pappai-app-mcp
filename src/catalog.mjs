// What the server offers, as features of the APP.
import { createHash } from 'node:crypto';
import { methodOptions } from './config.mjs';
import { isReadOnly, toolFilter } from './filter.mjs';

const string = {type: 'string'};
const object = (properties, required = []) => ({type: 'object', additionalProperties: false, properties, ...(required.length ? {required} : {})});
const OUT = {...string, pattern: '^/', description: 'Folder for files of the answer; lend it (`write`).'};
const ANSWER = {...object({id: string, action: {enum: ['accept', 'decline', 'cancel']}, content: {type: 'object'}}, ['id', 'action']),
  description: 'Answers `input_required`.'};
const RAW = {type: 'boolean', description: 'Write the raw answer to stdout.'};
const ANSWERS = {streams: {stdout: 'optional'}, lease: 'The folder of `out`, to write.'};
// pappai must not end the call before the APP does, which knows what to say about it.
const LATER_MS = 60_000;

const DOC = `Each tool of the MCP server is a method \`tools.NAME\`. \`help\` with the features \`tools.**\` lists them all with their descriptions; ask for the schema only of those that you are about to call.

Every method takes \`{arguments, out?, raw?, answer?}\`: \`arguments\` are those of the tool, described by the hint \`input.arguments\` and checked by the server.

The answer is \`{content, structured?}\`. \`content\` holds the blocks of the server in their order.

- **Files.** Images, audio and other binary data come as files: \`path\` with \`out\`, else \`file\`, an ID that \`mcp.file.get\` takes for one hour. \`out\` is an absolute path of a folder that the call lends to write. It may be new, but then lend the folder above it: what does not exist cannot be lent. No file in it is replaced. If the answer is over 64 KB, long texts (with a \`preview\`), \`structuredFile\` or the whole \`resultFile\` are files too, and \`shortened\` says so: a \`preview\` is only the start.
- **raw.** With \`raw: true\` the answer of the server goes to stdout as it is, in one JSON with binary data as base64, and the method returns \`{}\`. It may be large: redirect it to a file.
- **\`resource_link\`** names a resource of the server, not a file: read it with \`resources.read\`.
- **\`input_required\`.** The server asks something: \`data\` is \`{id, mode, message, schema | url}\`. Ask the user, then repeat the same call with \`answer: {id, action, content?}\`. The question waits for 15 minutes.
- **\`tool_failed\`** is an error of the tool, with its answer in \`data\`. After \`timeout\` or \`mcp_unavailable\` the tool may have done its work: check before you repeat it.`;

/** What pappai takes as a name; the names of tools that collide get a number. */
function methodNames(tools) {
  const names = new Map();
  for (const {name} of tools) {
    const base = name.split('.').map(p => p.replace(/[^A-Za-z0-9_-]/g, '_') || '_').join('.');
    let own = base;
    for (let n = 2; names.has(`tools.${own}`); n++) own = `${base}-${n}`;
    names.set(`tools.${own}`, name);
  }
  return names;
}

const brief = text => { const line = text.trim().split('\n')[0]; return line.length > 300 ? `${line.slice(0, 299).toWellFormed()}…` : line; };

/**
 * @param {{tools: object[], capabilities: object, instructions?: string} | null} server null: not known yet
 * @returns {{features: Record<string, object>, names: Map<string, string>, version: string}} names: method => tool
 */
export function catalog(server, config) {
  const options = methodOptions(config), features = {};
  if (!options.methods || !server) return {features, names: new Map(), version: ''};
  const method = (description, input, extra = {}) => ({type: 'method', handler: 'main', description, readOnly: true, timeoutMs: options.timeoutMs + LATER_MS, schema: {input}, ...extra});
  const listed = server.tools.filter(toolFilter(config.tools)).sort((a, b) => (a.name < b.name ? -1 : 1));
  const names = methodNames(listed), {capabilities} = server;
  if (capabilities.tools) {
    features.tools = {type: 'document', description: `The tools of the MCP server${config.description ? `: ${brief(config.description)}` : ''}. The features \`tools.**\` list them.`, doc: `${DOC}${server.instructions ? `\n\n## From the server\n\n${server.instructions}` : ''}`};
    const byName = new Map(listed.map(t => [t.name, t]));
    for (const [name, original] of names) {
      const tool = byName.get(original), about = tool.description?.trim() || tool.title || '';
      const renamed = name === `tools.${original}` ? '' : ` (the tool ${JSON.stringify(original)})`;
      const {readOnly: _, ...rest} = method(`${brief(about) || original}${renamed}`, object({arguments: {type: 'object'}, out: OUT, raw: RAW, answer: ANSWER}), ANSWERS);
      features[name] = {...rest, ...(isReadOnly(tool) ? {readOnly: true} : {}), ...(brief(about) !== about ? {doc: about} : {}),
        hints: {'input.arguments': {format: 'json-schema', content: tool.inputSchema ?? {type: 'object'}}, ...(tool.outputSchema ? {'result.structured': {format: 'json-schema', content: tool.outputSchema}} : {})}};
    }
  }
  const page = object({cursor: {...string, description: '`nextCursor` of the page before.'}});
  if (capabilities.resources) Object.assign(features, {
    resources: {type: 'document', description: 'What can be read from the MCP server by its address.', doc: '`resources.list` names resources and `resources.templates` patterns of addresses to fill in. `resources.read` answers like the methods of `tools`: `{contents}`, with binary data and long texts as files.'},
    'resources.list': method('List the resources of the server.', page),
    'resources.templates': method('List the templates of addresses, such as repo://{owner}/{name}.', page),
    'resources.read': method('Read a resource by its address.', object({uri: string, out: OUT, raw: RAW, answer: ANSWER}, ['uri']), ANSWERS),
  });
  if (capabilities.prompts) Object.assign(features, {
    prompts: {type: 'document', description: 'Prompts that the MCP server has prepared.', doc: '`prompts.get` fills a prompt in and answers `{messages}` for a model.'},
    'prompts.list': method('List the prompts of the server and their arguments.', page),
    'prompts.get': method('Fill in a prompt.', object({name: string, arguments: {type: 'object', additionalProperties: string}, out: OUT, raw: RAW, answer: ANSWER}, ['name']), ANSWERS),
  });
  const version = createHash('sha256').update(JSON.stringify(features)).digest('hex').slice(0, 16);
  // The entry that tells a new process which list pappai has.
  for (const top of ['tools', 'resources', 'prompts']) if (features[top]) features[top].version = version;
  return {features, names, version};
}
