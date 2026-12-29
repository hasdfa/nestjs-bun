import { expect, test } from 'bun:test';
import { percentBytes } from '../src/internal/percent-bytes.js';

test('percent escapes decode once and leave invalid sequences and literal plus signs intact', () => {
  expect(percentBytes('é+%00%aF%Ff%2520%g0%1Z%%41%2%').toString('latin1'))
    .toBe('é+\x00\xaf\xff%20%g0%1Z%A%2%');
});
