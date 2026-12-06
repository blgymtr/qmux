// choose-tree (stage 11): the workspace -> window -> pane tree behind Ctrl+B s / w and the
// choose-tree command. Pure functions shared by the browser and the hub (the CLI prints the
// same tree as text); no DOM here, so node:test runs them.
//
// A row is { key, kind: 'workspace' | 'window' | 'pane', depth, ws, ... }. Keys are stable
// across rebuilds ('ws:<id>', 'win:<id>', 'pane:<id>'), so the selection and the open nodes
// survive layout and pane updates.
import { leaves, findWindow, currentWindow, selectWindow, selectPane } from './layout.js';
import { windowLabel } from './ui.js';

export const wsKey = (id) => `ws:${id}`;
export const winKey = (id) => `win:${id}`;
export const paneKey = (id) => `pane:${id}`;

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// Workspaces in catalog order, then any a window names that the catalog does not know.
function workspaceList(layout, workspaces) {
  const list = (workspaces || []).map((w) => ({ id: w.id, type: w.type || 'general' }));
  for (const w of layout.windows) {
    if (w.workspace && !list.some((x) => x.id === w.workspace)) list.push({ id: w.workspace, type: 'general' });
  }
  return list;
}

// A pane's host id as the hub sends it (pc, mac, vm, vps, ...). No host is the PC; a string that is
// not a host id becomes '?' (labelled REMOTE), so a pane is never shown as [PC] by mistake.
const plainHostId = (h) => (h === undefined || h === null ? 'pc' : typeof h === 'string' && /^[a-z][a-z0-9-]{0,15}$/.test(h) ? h : '?');
// Default host label: the id in upper case (a hosts[] entry's default label; pc -> PC, mac -> MAC).
// The browser passes hello.hosts labels instead (ui.js hostTag), the hub its host list's labels.
const idLabel = (h) => (plainHostId(h) === '?' ? 'REMOTE' : plainHostId(h).toUpperCase().slice(0, 8));

// The visible rows. pane(id) -> pane info ({ host, title, state }) or null; base: base-index;
// expanded: Set of open keys; all: every node open (the CLI's text tree).
export function buildTree({ layout, workspaces = [], pane = () => null, base = 0, expanded = new Set(), all = false }) {
  const rows = [];
  const cur = layout.current;
  const titleOf = (id) => (pane(id) || {}).title || '';
  for (const ws of workspaceList(layout, workspaces)) {
    const wins = [];
    layout.windows.forEach((w, i) => { if (w.workspace === ws.id) wins.push({ w, i }); });
    const open = wins.length > 0 && (all || expanded.has(wsKey(ws.id)));
    rows.push({
      key: wsKey(ws.id), kind: 'workspace', depth: 0, ws: ws.id, type: ws.type, windows: wins.length,
      current: wins.some(({ w }) => w.id === cur), expandable: wins.length > 0, expanded: open,
    });
    if (!open) continue;
    for (const { w, i } of wins) {
      const ids = leaves(w.root);
      const wOpen = ids.length > 0 && (all || expanded.has(winKey(w.id)));
      rows.push({
        key: winKey(w.id), kind: 'window', depth: 1, ws: ws.id, win: w.id, index: i + base,
        label: windowLabel(w, titleOf), panes: ids.length, current: w.id === cur, zoom: Boolean(w.zoom),
        active: w.active, expandable: ids.length > 0, expanded: wOpen,
      });
      if (!wOpen) continue;
      ids.forEach((id, n) => {
        const p = pane(id) || {};
        rows.push({
          key: paneKey(id), kind: 'pane', depth: 2, ws: ws.id, win: w.id, pane: id, n,
          host: plainHostId(p.host), title: p.title || '', state: p.state || '',
          active: id === w.active, current: w.id === cur && id === w.active, expandable: false, expanded: false,
        });
      });
    }
  }
  return rows;
}

// Where the tree starts. mode 'w' (Ctrl+B w): every workspace open, the current window open and
// selected. mode 's' (Ctrl+B s, the default): the current workspace open and selected.
export function initialTree(layout, mode = 's') {
  const cur = currentWindow(layout);
  const expanded = new Set();
  if (mode === 'w') {
    for (const w of layout.windows) expanded.add(wsKey(w.workspace));
    if (cur) expanded.add(winKey(cur.id));
    return { expanded, sel: cur ? winKey(cur.id) : null };
  }
  if (cur) expanded.add(wsKey(cur.workspace));
  return { expanded, sel: cur ? wsKey(cur.workspace) : null };
}

const indexOf = (rows, sel) => rows.findIndex((r) => r.key === sel);

// j / k / arrows: one row up or down, wrapping around like tmux.
export function moveSel(rows, sel, delta) {
  if (!rows.length) return null;
  const i = indexOf(rows, sel);
  if (i < 0) return rows[0].key;
  const n = rows.length;
  return rows[(((i + delta) % n) + n) % n].key;
}

// Home / End.
export function edgeSel(rows, last) {
  if (!rows.length) return null;
  return rows[last ? rows.length - 1 : 0].key;
}

const parentKey = (row) => (row.kind === 'pane' ? winKey(row.win) : row.kind === 'window' ? wsKey(row.ws) : null);

// Left / h: close an open node, else move to its parent. -> { expanded, sel }
export function collapse(rows, expanded, sel) {
  const row = rows[indexOf(rows, sel)];
  if (!row) return { expanded, sel };
  if (row.expandable && row.expanded) {
    const next = new Set(expanded);
    next.delete(row.key);
    return { expanded: next, sel };
  }
  return { expanded, sel: parentKey(row) || sel };
}

// Right / l: open a closed node, else move to its first child. -> { expanded, sel }
export function expand(rows, expanded, sel) {
  const i = indexOf(rows, sel);
  const row = rows[i];
  if (!row || !row.expandable) return { expanded, sel };
  if (!row.expanded) return { expanded: new Set(expanded).add(row.key), sel };
  const child = rows[i + 1];
  return { expanded, sel: child && child.depth > row.depth ? child.key : sel };
}

// After a rebuild: the same row if it is still there, else its window, its workspace, the row now
// at its old place, or the first row.
export function keepSel(rows, sel, prevRows = []) {
  if (!rows.length) return null;
  if (indexOf(rows, sel) >= 0) return sel;
  const prev = prevRows[indexOf(prevRows, sel)];
  if (prev) {
    for (const k of [prev.win !== undefined ? winKey(prev.win) : null, wsKey(prev.ws)]) {
      if (k && indexOf(rows, k) >= 0) return k;
    }
    return rows[Math.min(indexOf(prevRows, sel), rows.length - 1)].key;
  }
  return rows[0].key;
}

// Enter: the layout with the row's window or pane selected (a workspace: its first window),
// or null when there is nothing to show.
export function jumpLayout(layout, row) {
  if (!row) return null;
  if (row.kind === 'pane') return findWindow(layout, row.win) && leaves(findWindow(layout, row.win).root).includes(row.pane) ? selectPane(layout, row.pane) : null;
  if (row.kind === 'window') return findWindow(layout, row.win) ? selectWindow(layout, row.win) : null;
  const first = layout.windows.find((w) => w.workspace === row.ws);
  return first ? selectWindow(layout, first.id) : null;
}

// x: the panes to close for a row (a pane, or every pane of a window). A workspace row closes nothing.
export function closeList(layout, row) {
  if (!row) return [];
  if (row.kind === 'pane') return [row.pane];
  if (row.kind === 'window') { const w = findWindow(layout, row.win); return w ? leaves(w.root) : []; }
  return [];
}

// The pane whose screen the preview shows: the pane, the window's active pane, or for a workspace
// the active pane of its current window (else its first window).
export function previewPaneOf(layout, row) {
  if (!row) return null;
  if (row.kind === 'pane') return row.pane;
  if (row.kind === 'window') { const w = findWindow(layout, row.win); return w ? w.active : null; }
  const cur = currentWindow(layout);
  const w = cur && cur.workspace === row.ws ? cur : layout.windows.find((x) => x.workspace === row.ws);
  return w ? w.active : null;
}

// One row as text (the CLI tree and the browser's row titles). labelOf(host id) -> host label
// (the hub passes its host list's labels; by default the id in upper case).
export function rowText(row, labelOf = idLabel) {
  if (row.kind === 'workspace') return `${row.ws} (${row.type}) - ${plural(row.windows, 'window')}${row.current ? ' (current)' : ''}`;
  if (row.kind === 'window') return `${row.index}: ${row.label}${row.current ? '*' : ''}${row.zoom ? 'Z' : ''} (${plural(row.panes, 'pane')}) @${row.win}`;
  return `%${row.pane} [${labelOf(row.host)}] ${row.title} ${row.state}${row.active ? ' (active)' : ''}`;
}

export function treeText(rows, labelOf = idLabel) {
  return rows.map((r) => `${'  '.repeat(r.depth)}${rowText(r, labelOf)}`).join('\n');
}
