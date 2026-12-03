import test from 'node:test';
import assert from 'node:assert/strict';
import { recoveryCodesText } from '../public/js/security-settings.js';

test('the recovery codes file names the user and lists one code per line', () => {
  const text = recoveryCodesText('ana', ['abcde-fghjk', 'mnpqr-stuvw'], new Date(2026, 11, 3, 10, 30));
  const lines = text.split('\n');
  assert.equal(lines[0], 'Finance Chat: códigos de recuperação');
  assert.equal(lines[1], 'Usuário: ana');
  assert.match(lines[2], /^Gerados em: 03\/12\/2026/);
  assert.deepEqual(lines.slice(-3), ['abcde-fghjk', 'mnpqr-stuvw', '']);
});
