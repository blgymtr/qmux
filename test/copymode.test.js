// Stage 11 vi copy mode: the pure motions, search, selections and the key -> model reducer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as CM from '../public/copymode.js';
import { copyModeKey } from '../public/keys.js';

const LINES = [
  'foo bar-baz qux',   // 0
  '',                  // 1
  '  indented(x) end', // 2
  'last line',         // 3
];
const at = (p) => [p.row, p.col];

test('character classes: word, punctuation, blank; WORD joins them', () => {
  assert.equal(CM.charClass('a'), 1);
  assert.equal(CM.charClass('_'), 1);
  assert.equal(CM.charClass('7'), 1);
  assert.equal(CM.charClass(String.fromCharCode(0xe7)), 1, 'a non-ASCII letter (c cedilla) is a word character');
  assert.equal(CM.charClass('-'), 2);
  assert.equal(CM.charClass(' '), 0);
  assert.equal(CM.charClass(undefined), 0);
  assert.equal(CM.charClass('-', true), 1);
});

test('w: next word start, punctuation is its own word, empty lines stop, end of buffer stays', () => {
  assert.deepEqual(at(CM.wordNext(LINES, 0, 0)), [0, 4]);
  assert.deepEqual(at(CM.wordNext(LINES, 0, 4)), [0, 7], 'bar -> -');
  assert.deepEqual(at(CM.wordNext(LINES, 0, 7)), [0, 8], '- -> baz');
  assert.deepEqual(at(CM.wordNext(LINES, 0, 12)), [1, 0], 'qux -> the empty line');
  assert.deepEqual(at(CM.wordNext(LINES, 1, 0)), [2, 2], 'empty line -> first word, blanks skipped');
  assert.deepEqual(at(CM.wordNext(LINES, 3, 5)), [3, 8], 'last word: to the last character');
  assert.deepEqual(at(CM.wordNext(LINES, 0, 4, true)), [0, 12], 'W: bar-baz is one WORD');
});

test('e: end of word, across lines; b: start of word, across lines', () => {
  assert.deepEqual(at(CM.wordEnd(LINES, 0, 0)), [0, 2]);
  assert.deepEqual(at(CM.wordEnd(LINES, 0, 2)), [0, 6], 'at an end: the next end');
  assert.deepEqual(at(CM.wordEnd(LINES, 0, 14)), [2, 9], 'over the empty line to "indented"');
  assert.deepEqual(at(CM.wordEnd(LINES, 0, 4, true)), [0, 10], 'E: end of bar-baz');
  assert.deepEqual(at(CM.wordPrev(LINES, 0, 10)), [0, 8]);
  assert.deepEqual(at(CM.wordPrev(LINES, 0, 8)), [0, 7]);
  assert.deepEqual(at(CM.wordPrev(LINES, 2, 2)), [1, 0], 'to the empty line');
  assert.deepEqual(at(CM.wordPrev(LINES, 1, 0)), [0, 12]);
  assert.deepEqual(at(CM.wordPrev(LINES, 0, 0)), [0, 0], 'start of buffer stays');
  assert.deepEqual(at(CM.wordPrev(LINES, 0, 12, true)), [0, 4], 'B: start of bar-baz');
});

test('f F t T and their repeats', () => {
  const line = 'a,b,c,d';
  assert.equal(CM.findChar(line, 0, ',', 'f'), 1);
  assert.equal(CM.findChar(line, 0, ',', 'f', 2), 3);
  assert.equal(CM.findChar(line, 0, ',', 't'), 0);
  assert.equal(CM.findChar(line, 0, ',', 't', 1, true), 2, '; after t jumps past the neighbour');
  assert.equal(CM.findChar(line, 6, ',', 'F'), 5);
  assert.equal(CM.findChar(line, 6, ',', 'T'), 6);
  assert.equal(CM.findChar(line, 0, 'z', 'f'), null);
  assert.equal(CM.findChar(line, 0, ',', 'F'), null);
  assert.equal(CM.firstNonBlank('   x'), 3);
  assert.equal(CM.firstNonBlank(''), 0);
});

test('search: smart case, forward / backward, wraps around', () => {
  const lines = ['alpha Beta', 'gamma beta', 'delta'];
  assert.deepEqual(CM.search(lines, { row: 0, col: 0 }, 'beta', 1), { row: 0, col: 6, wrapped: false }, 'lower case: any case');
  assert.deepEqual(CM.search(lines, { row: 0, col: 0 }, 'beta2', 1), null);
  assert.deepEqual(CM.search(lines, { row: 0, col: 6 }, 'Beta', 1), { row: 0, col: 6, wrapped: true }, 'capital: exact case only, wraps back to itself');
  assert.deepEqual(CM.search(lines, { row: 1, col: 6 }, 'beta', 1), { row: 0, col: 6, wrapped: true });
  assert.deepEqual(CM.search(lines, { row: 1, col: 6 }, 'beta', -1), { row: 0, col: 6, wrapped: false });
  assert.deepEqual(CM.search(lines, { row: 0, col: 6 }, 'beta', -1), { row: 1, col: 6, wrapped: true });
  assert.deepEqual(CM.search(lines, { row: 0, col: 0 }, 'alpha', -1), { row: 0, col: 0, wrapped: true }, 'a match at column 0 is found only after the wrap');
  assert.equal(CM.search(lines, { row: 0, col: 0 }, '', 1), null);
  assert.equal(CM.caseSensitive('abc'), false);
  assert.equal(CM.caseSensitive('aBc'), true);
});

test('selections: char and line ranges, ordered, with text and cell length', () => {
  const m = { ...CM.initCopy({ row: 2, col: 4, top: 0 }, LINES), mode: 'char', anchor: { row: 0, col: 8 } };
  const sel = CM.selectionRange(m);
  assert.deepEqual(sel, { mode: 'char', start: { row: 0, col: 8 }, end: { row: 2, col: 4 } });
  assert.equal(CM.selectedText(LINES, sel), 'baz qux\n\n  ind');
  assert.equal(CM.cellLength(sel, 80), 2 * 80 + 4 - 8 + 1);
  const line = CM.selectionRange({ ...m, mode: 'line' });
  assert.equal(CM.selectedText(LINES, line), 'foo bar-baz qux\n\n  indented(x) end');
  assert.equal(CM.selectionRange({ ...m, mode: null }), null);
});

// Drives the reducer with key events, the way app.js does.
function drive(lines, keys, { row = 0, col = 0, top = 0, rows = 3 } = {}) {
  let m = CM.initCopy({ row, col, top }, lines);
  const effects = [];
  for (const k of keys) {
    const ev = typeof k === 'string' ? { key: k } : k;
    const act = copyModeKey(ev, { pending: m.pending, count: m.count });
    if (act.action === 'ignore') continue;
    const r = CM.copyStep(m, act, { lines, rows, top: m.top });
    m = r.m;
    if (r.effect) effects.push(r.effect);
  }
  return { m, effects };
}

test('reducer: hjkl, counts, the wanted column, 0 ^ $', () => {
  let { m } = drive(LINES, ['l', 'l', 'l', 'l', 'l', 'l', 'j', 'j']);
  assert.deepEqual([m.row, m.col], [2, 6], 'the column is kept over the empty line');
  ({ m } = drive(LINES, ['$', 'j', 'j']));
  assert.deepEqual([m.row, m.col], [2, 16], '$ sticks to the line end');
  ({ m } = drive(LINES, ['2', 'w']));
  assert.deepEqual([m.row, m.col], [0, 7]);
  ({ m } = drive(LINES, ['1', '0', 'l']));
  assert.deepEqual([m.row, m.col], [0, 10], '0 after a digit is part of the count');
  ({ m } = drive(LINES, ['j', 'j', '$', '0']));
  assert.equal(m.col, 0);
  ({ m } = drive(LINES, ['j', 'j', '^']));
  assert.equal(m.col, 2);
  ({ m } = drive(LINES, ['5', 'j']));
  assert.equal(m.row, 3, 'clamped to the last line');
  ({ m } = drive(LINES, ['G', 'g']));
  assert.deepEqual([m.row, m.col], [0, 0]);
});

test('reducer: the viewport follows the cursor; Ctrl+u / Ctrl+d / Ctrl+f / Ctrl+b and H M L', () => {
  const lines = Array.from({ length: 50 }, (_, i) => `line ${i}`);
  let { m } = drive(lines, ['G'], { rows: 10 });
  assert.deepEqual([m.row, m.top], [49, 40]);
  ({ m } = drive(lines, [{ key: 'u', ctrlKey: true }], { row: 49, top: 40, rows: 10 }));
  assert.deepEqual([m.row, m.top], [44, 35]);
  ({ m } = drive(lines, [{ key: 'd', ctrlKey: true }], { row: 5, top: 0, rows: 10 }));
  assert.deepEqual([m.row, m.top], [10, 5]);
  ({ m } = drive(lines, [{ key: 'f', ctrlKey: true }], { row: 0, top: 0, rows: 10 }));
  assert.deepEqual([m.row, m.top], [8, 8]);
  ({ m } = drive(lines, [{ key: 'b', ctrlKey: true }], { row: 20, top: 15, rows: 10 }));
  assert.deepEqual([m.row, m.top], [12, 7]);
  ({ m } = drive(lines, ['k'], { row: 20, top: 20, rows: 10 }));
  assert.deepEqual([m.row, m.top], [19, 19], 'moving above the view scrolls it');
  ({ m } = drive(lines, ['L'], { row: 22, top: 20, rows: 10 }));
  assert.equal(m.row, 29);
  ({ m } = drive(lines, ['H'], { row: 22, top: 20, rows: 10 }));
  assert.equal(m.row, 20);
  ({ m } = drive(lines, ['M'], { row: 22, top: 20, rows: 10 }));
  assert.equal(m.row, 24);
  ({ m } = drive(lines, [{ key: 'e', ctrlKey: true }], { row: 20, top: 20, rows: 10 }));
  assert.deepEqual([m.row, m.top], [21, 21], 'Ctrl+e scrolls and drags the cursor along');
});

test('reducer: f / t with ; and , ; Escape drops a pending find', () => {
  let { m } = drive(['a,b,c,d'], ['f', ',', ';', ';']);
  assert.equal(m.col, 5);
  ({ m } = drive(['a,b,c,d'], ['f', ',', ';', ',']));
  assert.equal(m.col, 1);
  ({ m } = drive(['a,b,c,d'], ['t', ',']));
  assert.equal(m.col, 0);
  ({ m } = drive(['a,b,c,d'], ['f', 'Escape', 'l']));
  assert.equal(m.col, 1, 'Escape cancelled the find; l moved one');
  assert.equal(m.pending, null);
});

test('reducer: / ? ask for a prompt; search, n and N move and remember', () => {
  const lines = ['one two', 'two three', 'three two'];
  let r = drive(lines, ['/']);
  assert.deepEqual(r.effects, ['prompt']);
  let m = r.m;
  const step = (act) => { const x = CM.copyStep(m, act, { lines, rows: 3, top: 0 }); m = x.m; return x; };
  step({ action: 'search', pattern: 'two', dir: 1 });
  assert.deepEqual([m.row, m.col], [0, 4]);
  step({ action: 'search-next' });
  assert.deepEqual([m.row, m.col], [1, 0]);
  step({ action: 'search-next' });
  assert.deepEqual([m.row, m.col], [2, 6]);
  step({ action: 'search-next' });
  assert.deepEqual([m.row, m.col], [0, 4]);
  assert.match(m.note, /bottom/);
  step({ action: 'search-prev' });
  assert.deepEqual([m.row, m.col], [2, 6]);
  step({ action: 'search', pattern: '', dir: -1 });
  assert.deepEqual([m.row, m.col], [1, 0], 'an empty pattern reuses the last one');
  step({ action: 'search', pattern: 'nope', dir: 1 });
  assert.match(m.note, /not found/);
  assert.deepEqual([m.row, m.col], [1, 0]);
  r = drive(lines, ['?']);
  assert.deepEqual(r.effects, ['prompt']);
});

test('reducer: v / V toggle selections, o swaps the ends, y / Enter copy, q / Esc leave', () => {
  let { m, effects } = drive(LINES, ['v', 'w', 'w']);
  assert.deepEqual(CM.selectionRange(m), { mode: 'char', start: { row: 0, col: 0 }, end: { row: 0, col: 7 } });
  ({ m } = drive(LINES, ['v', 'w', 'o']));
  assert.deepEqual([m.row, m.col, m.anchor.col], [0, 0, 4]);
  ({ m } = drive(LINES, ['v', 'v']));
  assert.equal(CM.selectionRange(m), null, 'v again ends the selection');
  ({ m } = drive(LINES, ['V', 'j', 'j']));
  assert.equal(CM.selectedText(LINES, CM.selectionRange(m)), 'foo bar-baz qux\n\n  indented(x) end');
  ({ m } = drive(LINES, ['v', 'V']));
  assert.equal(m.mode, 'line', 'v then V switches to lines');
  ({ effects } = drive(LINES, ['v', 'y']));
  assert.deepEqual(effects, ['copy']);
  ({ effects } = drive(LINES, ['Enter']));
  assert.deepEqual(effects, ['copy']);
  ({ effects } = drive(LINES, ['q']));
  assert.deepEqual(effects, ['exit']);
  ({ effects } = drive(LINES, ['Escape']));
  assert.deepEqual(effects, ['exit']);
  ({ effects } = drive(LINES, [{ key: 'c', ctrlKey: true }]));
  assert.deepEqual(effects, ['exit']);
});

test('copy-mode status: position, selection kind, pending keys', () => {
  const m = CM.initCopy({ row: 4, col: 0, top: 0 }, Array(10).fill('x'));
  assert.equal(CM.copyStatus(m, 10), '[5/10]');
  assert.equal(CM.copyStatus({ ...m, mode: 'line' }, 10), 'VISUAL LINE [5/10]');
  assert.equal(CM.copyStatus({ ...m, mode: 'char', count: 3 }, 10), 'VISUAL [5/10] 3');
  assert.equal(CM.copyStatus({ ...m, pending: 'f' }, 10), '[5/10] f_');
});

test('initCopy clamps the cursor into the buffer and the line', () => {
  const m = CM.initCopy({ row: 99, col: 50, top: -3 }, LINES);
  assert.deepEqual([m.row, m.col, m.top], [3, 8, 0]);
  const e = CM.initCopy({ row: 0, col: 5, top: 0 }, []);
  assert.deepEqual([e.row, e.col], [0, 0]);
});
