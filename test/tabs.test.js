import test from 'node:test';
import assert from 'node:assert/strict';
import { tabKeyTarget } from '../public/js/tabs.js';

test('arrow keys move between tabs on both axes and wrap around', () => {
  assert.equal(tabKeyTarget('ArrowDown', 0, 4), 1);
  assert.equal(tabKeyTarget('ArrowRight', 0, 4), 1);
  assert.equal(tabKeyTarget('ArrowUp', 0, 4), 3);
  assert.equal(tabKeyTarget('ArrowLeft', 0, 4), 3);
  assert.equal(tabKeyTarget('ArrowDown', 3, 4), 0);
});

test('Home and End jump to the first and last tab; other keys are ignored', () => {
  assert.equal(tabKeyTarget('Home', 2, 4), 0);
  assert.equal(tabKeyTarget('End', 0, 4), 3);
  assert.equal(tabKeyTarget('Enter', 1, 4), null);
  assert.equal(tabKeyTarget('a', 1, 4), null);
  assert.equal(tabKeyTarget('ArrowDown', 0, 0), null);
});
