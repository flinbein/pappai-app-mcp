import assert from 'node:assert/strict';
import test from 'node:test';
import { toolFilter } from '../src/filter.mjs';

const pass = (rules, names) => names.filter(toolFilter(...rules));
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
