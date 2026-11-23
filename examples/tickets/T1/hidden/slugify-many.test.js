// Hidden test: copied into the coder's worktree as test/hidden-slugify-many.test.js after the run, never shown before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slugify, slugifyMany } from '../index.js';

test('repeats get -2, -3 in order of appearance', () => assert.deepEqual(slugifyMany(['A b', 'a B', 'c', 'A-B']), ['a-b', 'a-b-2', 'c', 'a-b-3']));
test('a generated suffix never collides with a natural slug', () => assert.deepEqual(slugifyMany(['A', 'A', 'A-2']), ['a', 'a-2', 'a-2-2']));
test('an empty list gives an empty list', () => assert.deepEqual(slugifyMany([]), []));
test('slugify is unchanged', () => assert.equal(slugify(' Hello, World '), 'hello-world'));
