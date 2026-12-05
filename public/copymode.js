// vi copy mode (stage 11): the pure part. Motions over the pane's buffer lines, the cursor clamp,
// counts, f/t finds, smart-case search with wrap and the v / V selection ranges. app.js keeps the
// model per copy session, reads the lines from xterm.js lazily and draws the cursor and selection.
//
// Lines are physical buffer rows (row 0 = the oldest scrollback line), columns are string indexes
// of the row's text with trailing blanks trimmed. A "source" is { count, line(i) } or a plain array.

const src = (lines) => (Array.isArray(lines) ? { count: lines.length, line: (i) => lines[i] ?? '' } : lines);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const lastCol = (line) => Math.max(0, line.length - 1);

// 0 blank, 1 word ([letters digits _]), 2 other (punctuation). big (W/B/E): every non-blank is 1.
export function charClass(ch, big = false) {
  if (ch === undefined || ch === '' || /\s/.test(ch)) return 0;
  if (big) return 1;
  return /[\p{L}\p{N}_]/u.test(ch) ? 1 : 2;
}

// w / W: the start of the next word. An empty line counts as a word, like vi.
export function wordNext(lines, row, col, big = false) {
  const S = src(lines);
  let line = S.line(row);
  const c = charClass(line[col], big);
  if (c !== 0) while (col < line.length && charClass(line[col], big) === c) col++;
  for (;;) {
    while (col < line.length && charClass(line[col], big) === 0) col++;
    if (col < line.length) return { row, col };
    if (row + 1 >= S.count) return { row, col: lastCol(line) };
    row++;
    col = 0;
    line = S.line(row);
    if (!line.length) return { row, col: 0 };
  }
}

// e / E: the end of this word, or of the next one when already at an end.
export function wordEnd(lines, row, col, big = false) {
  const S = src(lines);
  let line = S.line(row);
  col++;
  for (;;) {
    while (col < line.length && charClass(line[col], big) === 0) col++;
    if (col < line.length) break;
    if (row + 1 >= S.count) return { row, col: lastCol(line) };
    row++;
    col = 0;
    line = S.line(row);
  }
  const c = charClass(line[col], big);
  while (col + 1 < line.length && charClass(line[col + 1], big) === c) col++;
  return { row, col };
}

// b / B: the start of this word, or of the previous one when already at a start.
export function wordPrev(lines, row, col, big = false) {
  const S = src(lines);
  let line = S.line(row);
  col = Math.min(col, line.length) - 1;
  for (;;) {
    while (col >= 0 && charClass(line[col], big) === 0) col--;
    if (col >= 0) break;
    if (row === 0) return { row: 0, col: 0 };
    row--;
    line = S.line(row);
    col = line.length - 1;
    if (!line.length) return { row, col: 0 };
  }
  const c = charClass(line[col], big);
  while (col > 0 && charClass(line[col - 1], big) === c) col--;
  return { row, col };
}

// ^: the first non-blank character.
export function firstNonBlank(line) {
  const i = line.search(/\S/);
  return i < 0 ? 0 : i;
}

// f F t T: the column of the count-th ch on the line, or null. repeat (; and ,): a t / T that
// already stands next to ch looks for the one after it, like vim.
export function findChar(line, col, ch, kind, count = 1, repeat = false) {
  let at = col;
  const skip = repeat && ((kind === 't' && line[col + 1] === ch) || (kind === 'T' && line[col - 1] === ch)) ? 1 : 0;
  for (let k = 0; k < count; k++) {
    if (kind === 'f' || kind === 't') {
      const i = line.indexOf(ch, at + 1 + (k === 0 ? skip : 0));
      if (i < 0) return null;
      at = i;
    } else {
      const from = at - 1 - (k === 0 ? skip : 0);
      if (from < 0) return null;
      const i = line.lastIndexOf(ch, from);
      if (i < 0) return null;
      at = i;
    }
  }
  if (kind === 't') return at - 1;
  if (kind === 'T') return at + 1;
  return at;
}

// Smart case: a pattern with a capital letter matches case-sensitively, otherwise not.
export const caseSensitive = (pattern) => pattern !== pattern.toLowerCase();

// / and ?: the next (dir 1) or previous (dir -1) plain-text match from the cursor, wrapping around
// the buffer. -> { row, col, wrapped } | null
export function search(lines, from, pattern, dir = 1) {
  const S = src(lines);
  if (!pattern || !S.count) return null;
  const norm = caseSensitive(pattern) ? (s) => s : (s) => s.toLowerCase();
  const p = norm(pattern);
  const n = S.count;
  for (let k = 0; k <= n; k++) {
    if (dir > 0) {
      const r = (from.row + k) % n;
      const line = norm(S.line(r));
      if (k === n) {
        const i = line.indexOf(p);
        return i >= 0 && i <= from.col ? { row: r, col: i, wrapped: true } : null;
      }
      const i = line.indexOf(p, k === 0 ? from.col + 1 : 0);
      if (i >= 0) return { row: r, col: i, wrapped: from.row + k >= n };
    } else {
      const r = (((from.row - k) % n) + n) % n;
      const line = norm(S.line(r));
      if (k === n) {
        const i = line.lastIndexOf(p);
        return i >= 0 && i >= from.col ? { row: r, col: i, wrapped: true } : null;
      }
      if (k === 0 && from.col - 1 < 0) continue;
      const i = k === 0 ? line.lastIndexOf(p, from.col - 1) : line.lastIndexOf(p);
      if (i >= 0) return { row: r, col: i, wrapped: from.row - k < 0 };
    }
  }
  return null;
}

// ---------------------------------------------------------------- the copy-mode model

// A new copy session. top is the viewport's first buffer row; the cursor is clamped to its line.
export function initCopy({ row, col, top }, lines) {
  const S = src(lines);
  const r = clamp(row, 0, Math.max(0, S.count - 1));
  const c = clamp(col, 0, lastCol(S.line(r)));
  return { row: r, col: c, want: c, top: Math.max(0, top), anchor: null, mode: null, count: 0, pending: null, find: null, search: null, note: '' };
}

// The ordered selection, or null without v / V.
export function selectionRange(m) {
  if (!m.mode || !m.anchor) return null;
  const a = m.anchor;
  const b = { row: m.row, col: m.col };
  const [start, end] = a.row < b.row || (a.row === b.row && a.col <= b.col) ? [a, b] : [b, a];
  return { mode: m.mode, start, end };
}

// xterm.js term.select(col, row, length): length counts cells across rows of `cols` cells.
export function cellLength(sel, cols) {
  return (sel.end.row - sel.start.row) * cols + sel.end.col - sel.start.col + 1;
}

// The selected text from the lines themselves (used when the terminal gives none).
export function selectedText(lines, sel) {
  const S = src(lines);
  const out = [];
  for (let r = sel.start.row; r <= sel.end.row; r++) {
    const line = S.line(r);
    if (sel.mode === 'line') out.push(line);
    else out.push(line.slice(r === sel.start.row ? sel.start.col : 0, r === sel.end.row ? sel.end.col + 1 : undefined));
  }
  return out.join('\n');
}

// One key in copy mode. act comes from keys.js copyModeKey (or { action: 'search', pattern, dir }
// from the / ? prompt); view = { lines, rows, top } with top the viewport's current first row.
// -> { m, effect? } where effect is 'copy', 'exit' or 'prompt' (with dir).
export function copyStep(m0, act, view) {
  const S = src(view.lines);
  const rows = Math.max(1, view.rows);
  const maxRow = Math.max(0, S.count - 1);
  const maxTop = Math.max(0, S.count - rows);
  const m = { ...m0, top: clamp(view.top ?? m0.top, 0, maxTop), note: '' };
  const a = act.action;

  if (a === 'count') { m.count = Math.min(m.count * 10 + act.n, 9999); return { m }; }
  if (a === 'cancel') { m.count = 0; m.pending = null; return { m }; }
  if (a === 'find') { m.pending = act.kind; return { m }; }
  const n = Math.max(1, m.count);
  m.count = 0;

  let effect = null;
  let dir = 0;
  switch (a) {
    case 'char': {
      const kind = m.pending;
      m.pending = null;
      if (!kind) return { m };
      m.find = { kind, ch: act.ch };
      const c = findChar(S.line(m.row), m.col, act.ch, kind, n);
      if (c === null) m.note = `no ${act.ch} on the line`; else { m.col = c; m.want = c; }
      break;
    }
    case 'find-again': case 'find-back': {
      if (!m.find) { m.note = 'no find to repeat (f F t T first)'; break; }
      const flip = { f: 'F', F: 'f', t: 'T', T: 't' };
      const kind = a === 'find-back' ? flip[m.find.kind] : m.find.kind;
      const c = findChar(S.line(m.row), m.col, m.find.ch, kind, n, true);
      if (c !== null) { m.col = c; m.want = c; }
      break;
    }
    case 'left': m.col = Math.max(0, m.col - n); m.want = m.col; break;
    case 'right': m.col = Math.min(lastCol(S.line(m.row)), m.col + n); m.want = m.col; break;
    case 'up': m.row = Math.max(0, m.row - n); break;
    case 'down': m.row = Math.min(maxRow, m.row + n); break;
    case 'word-next': case 'bigword-next': case 'word-prev': case 'bigword-prev': case 'word-end': case 'bigword-end': {
      const big = a.startsWith('big');
      const fn = a.endsWith('next') ? wordNext : a.endsWith('prev') ? wordPrev : wordEnd;
      let p = { row: m.row, col: m.col };
      for (let k = 0; k < n; k++) p = fn(S, p.row, p.col, big);
      m.row = p.row; m.col = p.col; m.want = p.col;
      break;
    }
    case 'line-start': m.col = 0; m.want = 0; break;
    case 'line-first': m.col = firstNonBlank(S.line(m.row)); m.want = m.col; break;
    case 'line-end': if (n > 1) m.row = Math.min(maxRow, m.row + n - 1); m.want = Infinity; break;
    case 'top': m.row = 0; m.col = 0; m.want = 0; break;
    case 'bottom': m.row = maxRow; m.col = 0; m.want = 0; break;
    case 'screen-top': m.row = Math.min(maxRow, m.top + n - 1); break;
    case 'screen-middle': m.row = m.top + Math.floor((Math.min(m.top + rows, S.count) - m.top - 1) / 2); break;
    case 'screen-bottom': m.row = Math.max(m.top, Math.min(maxRow, m.top + rows - n)); break;
    case 'half-up': case 'half-down': case 'page-up': case 'page-down': {
      const step = (a.startsWith('half') ? Math.max(1, Math.floor(rows / 2)) : Math.max(1, rows - 2)) * n;
      const sign = a.endsWith('up') ? -1 : 1;
      m.top = clamp(m.top + sign * step, 0, maxTop);
      m.row = clamp(m.row + sign * step, 0, maxRow);
      break;
    }
    case 'scroll-up': case 'scroll-down': {
      m.top = clamp(m.top + (a === 'scroll-up' ? -n : n), 0, maxTop);
      m.row = clamp(m.row, m.top, Math.min(maxRow, m.top + rows - 1));
      break;
    }
    case 'select-char': case 'select-line': {
      const mode = a === 'select-char' ? 'char' : 'line';
      if (m.mode === mode) { m.mode = null; m.anchor = null; } else { m.mode = mode; m.anchor = m.anchor || { row: m.row, col: m.col }; }
      break;
    }
    case 'swap-ends':
      if (m.anchor) { const { row, col } = m.anchor; m.anchor = { row: m.row, col: m.col }; m.row = row; m.col = col; m.want = col; }
      break;
    case 'clear-selection': m.mode = null; m.anchor = null; break;
    case 'search-forward': effect = 'prompt'; dir = 1; break;
    case 'search-back': effect = 'prompt'; dir = -1; break;
    case 'search': case 'search-next': case 'search-prev': {
      const s = a === 'search' ? { pattern: act.pattern || (m.search && m.search.pattern) || '', dir: act.dir } : m.search;
      if (!s || !s.pattern) { m.note = 'no search yet (/ or ? first)'; break; }
      m.search = { pattern: s.pattern, dir: s.dir };
      const d = a === 'search-prev' ? -s.dir : s.dir;
      let hit = null;
      let from = { row: m.row, col: m.col };
      for (let k = 0; k < n; k++) {
        const h = search(S, from, s.pattern, d);
        if (!h) break;
        hit = { ...h, wrapped: (hit && hit.wrapped) || h.wrapped };
        from = h;
      }
      if (!hit) { m.note = `not found: ${s.pattern}`; break; }
      m.row = hit.row; m.col = hit.col; m.want = hit.col;
      if (hit.wrapped) m.note = d > 0 ? 'search hit the bottom, went on at the top' : 'search hit the top, went on at the bottom';
      break;
    }
    case 'copy': effect = 'copy'; break;
    case 'exit': effect = 'exit'; break;
    default: return { m };
  }

  // Keep the column on the new line (vi's wanted column), then keep the cursor on screen.
  // Every move that sets a column also sets want, so up / down keep the column vi-style.
  const end = lastCol(S.line(m.row));
  m.col = m.want === Infinity ? end : clamp(m.want, 0, end);
  if (m.row < m.top) m.top = m.row;
  else if (m.row >= m.top + rows) m.top = Math.min(maxTop, m.row - rows + 1);
  return effect ? { m, effect, ...(effect === 'prompt' ? { dir } : {}) } : { m };
}

// The status line in copy mode: [row/total] and the selection kind.
export function copyStatus(m, count) {
  const sel = m.mode === 'line' ? 'VISUAL LINE ' : m.mode === 'char' ? 'VISUAL ' : '';
  const pend = m.pending ? ` ${m.pending}_` : m.count ? ` ${m.count}` : '';
  return `${sel}[${m.row + 1}/${count}]${pend}`;
}
