import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FileStore } from '../src/file-store.mjs';
import { fileName, LIMIT, present, SHORTENED } from '../src/results.mjs';

const b64 = text => Buffer.from(text).toString('base64');
async function show(result, limit) {
  const files = [];
  const out = await present(result, async (data, mimeType) => { files.push([data.toString(), mimeType]); return {file: `F${files.length}`}; }, limit);
  return {out: JSON.parse(JSON.stringify(out)), files};
}

test('blocks keep their order, and binary data becomes files', async () => {
  const {out, files} = await show({_meta: {x: 1}, content: [
    {type: 'text', text: 'a'}, {type: 'image', data: b64('img'), mimeType: 'image/png', annotations: {priority: 1}}, {type: 'resource', resource: {uri: 'x://1', mimeType: 'application/pdf', blob: b64('pdf')}},
    {type: 'resource', resource: {uri: 'x://2', text: 'inline'}}, {type: 'resource_link', uri: 'x://3', name: 'n'}, {type: 'audio', data: b64('snd'), mimeType: 'audio/wav'}, {type: 'new', what: 1}]});
  assert.deepEqual(out, {content: [
    {type: 'text', text: 'a'}, {type: 'image', mimeType: 'image/png', annotations: {priority: 1}, size: 3, file: 'F1'}, {type: 'resource', resource: {uri: 'x://1', mimeType: 'application/pdf', size: 3, file: 'F2'}},
    {type: 'resource', resource: {uri: 'x://2', text: 'inline'}}, {type: 'resource_link', uri: 'x://3', name: 'n'}, {type: 'audio', mimeType: 'audio/wav', size: 3, file: 'F3'}, {type: 'new', what: 1}]});
  assert.deepEqual(files, [['img', 'image/png'], ['pdf', 'application/pdf'], ['snd', 'audio/wav']]);
});

test('a text that repeats the structured content goes, another one stays', async () => {
  const structuredContent = {a: [1, 2]};
  const {out} = await show({content: [{type: 'text', text: '{ "a": [1,2] }'}, {type: 'text', text: '{"a":[1]}'}, {type: 'text', text: 'two'}], structuredContent});
  assert.deepEqual(out, {content: [{type: 'text', text: '{"a":[1]}'}, {type: 'text', text: 'two'}], structured: structuredContent});
  assert.deepEqual((await show({content: [], structuredContent: null})).out, {content: [], structured: null});
});

test('the limit counts bytes', async () => {
  const room = LIMIT - Buffer.byteLength(JSON.stringify({content: [{type: 'text', text: ''}]}));
  const at = text => show({content: [{type: 'text', text}]});
  assert.equal((await at('x'.repeat(room))).files.length, 0);
  const half = Math.floor(room / 2) + 1, over = await at('я'.repeat(half));
  assert.equal(over.files.length, 1);
  const [block] = over.out.content;
  assert.deepEqual([block.file, block.size, block.text, block.preview], ['F1', half * 2, undefined, 'я'.repeat(500)]);
  assert.match(over.out.shortened, /preview.*only the start.*mcp\.file\.get/s);
  assert.ok(Buffer.byteLength(JSON.stringify(over.out)) <= LIMIT);
});

test('the longest parts become files first', async () => {
  const {out, files} = await show({content: [{type: 'text', text: 's'.repeat(2000)}, {type: 'text', text: 'L'.repeat(9000)}], structuredContent: {v: 'v'.repeat(5000)}}, 8000);
  assert.equal(files.length, 1);
  assert.equal(out.content[1].file, 'F1');
  assert.equal(out.structured.v.length, 5000);
  const both = await show({content: [], structuredContent: {v: 'v'.repeat(9000)}}, 8000);
  assert.deepEqual(both.out, {shortened: SHORTENED, content: [], structuredFile: {mimeType: 'application/json', size: 9008, file: 'F1'}});
});

test('many short blocks become one file with the whole answer', async () => {
  const content = Array.from({length: 500}, (_, i) => ({type: 'text', text: `line ${i} ${'x'.repeat(100)}`}));
  const {out, files} = await show({content}, 8000);
  assert.deepEqual(Object.keys(out), ['shortened', 'resultFile']);
  assert.equal(files.length, 1);
  assert.deepEqual(JSON.parse(files[0][0]), {content});
});

test('resources and prompts', async () => {
  const read = await show({contents: [{uri: 'a', text: 'T'.repeat(9000), mimeType: 'text/markdown'}, {uri: 'b', blob: b64('B')}]}, 8000);
  assert.deepEqual(read.files.map(f => f[1]), ['application/octet-stream', 'text/markdown']);
  assert.deepEqual(read.out.contents[1], {uri: 'b', size: 1, file: 'F1'});
  assert.equal(read.out.contents[0].size, 9000);
  const get = await show({description: 'd', messages: [{role: 'user', content: {type: 'image', data: b64('i'), mimeType: 'image/png'}}, {role: 'user', content: {type: 'text', text: 'P'.repeat(9000)}}]}, 8000);
  assert.equal(get.out.messages[0].content.file, 'F1');
  assert.deepEqual([get.out.messages[1].role, get.out.messages[1].content.file, get.out.messages[1].content.preview.length], ['user', 'F2', 500]);
});

test('names of files are safe', () => {
  assert.equal(fileName('../../etc/passwd', 'ab', 1, 'image/png'), 'etc-passwd-ab-1.png');
  assert.equal(fileName('..', 'ab', 2, 'text/x-foo; charset=utf-8'), 'file-ab-2.txt');
  assert.equal(fileName('скрин', 'ab', 3), 'file-ab-3.bin');
});

test('stored files belong to who got them, for an hour, within the total', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-files-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  let now = 1000;
  const options = {now: () => now, total: 10}, store = new FileStore(join(dir, 'files'), options);
  assert.throws(() => store.get('A', 'f_none'), {code: 'not_found'});
  const a = store.put('A', Buffer.from('1234'), 'text/plain');
  // Another process reads the same folder.
  assert.deepEqual(new FileStore(join(dir, 'files'), options).get('A', a), {data: Buffer.from('1234'), mimeType: 'text/plain'});
  assert.throws(() => store.get('B', a), {code: 'not_found'});
  assert.throws(() => store.get('A', '../files/' + a), {code: 'not_found'});
  now++;
  const b = store.put('A', Buffer.from('1234'), 'text/plain');
  now++;
  const c = store.put('A', Buffer.from('1234'), 'text/plain');
  assert.throws(() => store.get('A', a), {code: 'not_found'});
  store.get('A', b);
  now += 3_600_000 - 1;
  assert.throws(() => store.get('A', b), {code: 'not_found'});
  store.get('A', c);
});
