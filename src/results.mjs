// The answer of an MCP server as the result of a method: binary data and long texts become files.
import { isDeepStrictEqual } from 'node:util';

/** The largest result of a method, in bytes of JSON. An agent reads all of it. */
export const LIMIT = 64 * 1024;
const PREVIEW = 500;
/** Said in an answer that is not whole: a reader must not take a preview for all of it. */
export const SHORTENED = 'The answer was too long: parts of it are files, and a `preview` is only the start of its text. Read a `path` directly and a `file` with `mcp.file.get`.';
// Shorter texts are not worth a file.
const WORTH = 1024;

const isObject = v => typeof v === 'object' && v !== null && !Array.isArray(v);
const sizeOf = v => Buffer.byteLength(JSON.stringify(v) ?? '');
const without = (value, key) => { const {[key]: _, ...rest} = value; return rest; };

/**
 * @param {object} result of tools/call (content), resources/read (contents) or prompts/get (messages)
 * @param {(data: Buffer, mimeType: string) => Promise<{path: string} | {file: string}>} save
 */
export async function present(result, save, limit = LIMIT) {
  const {_meta, resultType, isError, structuredContent, ...rest} = result;
  const out = {...rest};
  const binary = async (holder, key) => {
    const data = Buffer.from(holder[key], 'base64');
    return {...without(holder, key), size: data.length, ...await save(data, holder.mimeType ?? 'application/octet-stream')};
  };
  const contents = async c => (typeof c?.blob === 'string' ? binary(c, 'blob') : c);
  const block = async b => {
    if ((b?.type === 'image' || b?.type === 'audio') && typeof b.data === 'string') return binary(b, 'data');
    if (b?.type === 'resource' && isObject(b.resource)) return {...b, resource: await contents(b.resource)};
    return b;
  };
  if (Array.isArray(out.content)) {
    // Servers repeat the structured content as text for older clients.
    const repeats = b => { if (structuredContent === undefined || b?.type !== 'text') return false; try { return isDeepStrictEqual(JSON.parse(b.text), structuredContent); } catch { return false; } };
    out.content = await inOrder(out.content.filter(b => !repeats(b)), block);
  }
  if (Array.isArray(out.contents)) out.contents = await inOrder(out.contents, contents);
  if (Array.isArray(out.messages)) out.messages = await inOrder(out.messages, async m => ({...m, content: await block(m.content)}));
  if (structuredContent !== undefined) out.structured = structuredContent;

  let size = sizeOf(out);
  if (size <= limit) return out;
  const short = {shortened: SHORTENED, ...structuredClone(out)}, long = parts(short).filter(p => p.bytes >= WORTH).sort((a, b) => b.bytes - a.bytes);
  // Many short blocks: nothing is gained by making files of the few long ones.
  if (sizeOf(short) - long.reduce((n, p) => n + p.bytes, 0) <= limit) {
    // The longest first: a few files are better than many.
    for (const {move} of long) {
      await move(save);
      size = sizeOf(short);
      if (size <= limit) return short;
    }
  }
  const text = Buffer.from(JSON.stringify(out));
  return {shortened: SHORTENED, resultFile: {mimeType: 'application/json', size: text.length, ...await save(text, 'application/json')}};
}

// One after another, so that files are numbered as they stand in the answer.
async function inOrder(list, fn) {
  const out = [];
  for (const item of list) out.push(await fn(item));
  return out;
}

// What can become a file, with the bytes that it takes now.
function parts(out) {
  const found = [];
  const text = (holder, mimeType = 'text/plain') => found.push({bytes: sizeOf(holder.text), move: async save => {
    const data = Buffer.from(holder.text), preview = holder.text.slice(0, PREVIEW).toWellFormed();
    delete holder.text;
    Object.assign(holder, {size: data.length, ...await save(data, mimeType), preview});
  }});
  // A block of a kind that this APP does not know, a schema of a link and the like.
  const whole = (owner, key, name = key) => found.push({bytes: sizeOf(owner[key]), move: async save => {
    const value = owner[key], data = Buffer.from(JSON.stringify(value));
    delete owner[key];
    owner[name] = {...(name === key && typeof value?.type === 'string' ? {type: value.type} : {}), mimeType: 'application/json', size: data.length, ...await save(data, 'application/json')};
  }});
  const block = (owner, key) => {
    const b = owner[key], holder = isObject(b?.resource) ? b.resource : b;
    if (typeof holder?.text === 'string') text(holder, holder.mimeType); else whole(owner, key);
  };
  for (const list of [out.content, out.contents]) if (Array.isArray(list)) list.forEach((_, i) => block(list, i));
  if (Array.isArray(out.messages)) for (const m of out.messages) block(m, 'content');
  if (out.structured !== undefined) whole(out, 'structured', 'structuredFile');
  return found;
}

const EXTENSIONS = {'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg', 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav',
  'audio/ogg': 'ogg', 'video/mp4': 'mp4', 'application/pdf': 'pdf', 'application/zip': 'zip', 'application/json': 'json', 'text/plain': 'txt', 'text/markdown': 'md', 'text/html': 'html', 'text/csv': 'csv'};
/** A file name from what the server calls its things: nothing in it leads out of the folder. */
export function fileName(what, unique, n, mimeType = '') {
  const type = mimeType.split(';')[0].trim().toLowerCase();
  const name = String(what).replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'file';
  return `${name}-${unique}-${n}.${EXTENSIONS[type] ?? (type.startsWith('text/') ? 'txt' : 'bin')}`;
}
