import assert from 'node:assert/strict';
import test from 'node:test';
import { toolFilter } from '../src/filter.mjs';

const pass = (rules, names) => { const allows = toolFilter(...rules); return names.filter(name => allows({name})); };
const names = ['get_a', 'get_secret', 'set_a', 'get.x'];

test('allow and deny take names with *, deny wins', () => {
  assert.deepEqual(pass([{allow: ['get_*'], deny: ['get_secret']}], names), ['get_a']);
  assert.deepEqual(pass([{deny: ['*_a']}], names), ['get_secret', 'get.x']);
  assert.deepEqual(pass([{allow: ['get.x']}], [...names, 'getax']), ['get.x']);
});

test('an empty allow allows nothing, an absent one everything', () => {
  assert.deepEqual(pass([{allow: []}], names), []);
  assert.deepEqual(pass([{}], names), names);
  assert.deepEqual(pass([undefined, undefined], names), names);
});

test('rules intersect', () => {
  assert.deepEqual(pass([{allow: ['get_*']}, {allow: ['*_a']}], names), ['get_a']);
  assert.deepEqual(pass([{allow: ['get_*']}, {deny: ['get_a']}], names), ['get_secret']);
});

test('readOnly takes the tools that the server marks, and only those', () => {
  const tools = [{name: 'get', annotations: {readOnlyHint: true}}, {name: 'set', annotations: {readOnlyHint: false}}, {name: 'odd', annotations: {readOnlyHint: 'yes'}}, {name: 'bare'}];
  const pass = (...rules) => tools.filter(toolFilter(...rules)).map(t => t.name);
  assert.deepEqual(pass({readOnly: true}), ['get']);
  assert.deepEqual(pass({readOnly: false}), ['get', 'set', 'odd', 'bare']);
  assert.deepEqual(pass({readOnly: true, allow: ['set', 'bare']}), []);
  assert.deepEqual(pass({readOnly: true, deny: ['get']}), []);
  assert.deepEqual(pass({allow: ['*et']}, {readOnly: true}), ['get']);
  assert.equal(toolFilter({readOnly: true}).limited, true);
  assert.equal(toolFilter({readOnly: false}, {}).limited, false);
});
