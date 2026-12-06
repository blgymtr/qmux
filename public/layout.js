// Window and split layout, shared by the hub and the browser. Pure functions:
// every operation returns a new state and never touches the one it was given.
//
// state  = { windows: [Window], current: windowId | null, nextId, lastWindow?, lastWorkspace? }
// Window = { id, name, workspace, root: Node, active: paneId, zoom: bool, layout?, sync?,
//            monitorActivity?, monitorSilence?, lastActive? }
//          sync: true while synchronize-panes is on (input to one pane reaches every pane).
//          monitorActivity: true / monitorSilence: seconds (1-86400) are the monitor options.
// lastWindow (stage 14): the window that was current before the current one (last-window, Ctrl+B l);
// lastWorkspace: the workspace that was current before the last switch to another one
// (switch-client -l); lastActive: the pane that was active in the window before its active pane
// (last-pane, Ctrl+B ;). Each is left out when there is none; see setCurrent, setActive, tidyLast.
// Node   = { pane: id } | { dir: 'row' | 'col', children: [Node], sizes: [fractions summing to 1] }
// 'row' puts children side by side (tmux "%"), 'col' stacks them (tmux '"').

export const MIN_SIZE = 0.08;
const MAX_WINDOWS = 64;
const MAX_DEPTH = 16;

const clone = (s) => JSON.parse(JSON.stringify(s));
const isLeaf = (n) => n && typeof n === 'object' && 'pane' in n;

export function emptyLayout() {
  return { windows: [], current: null, nextId: 1 };
}

export function leaves(node, out = []) {
  if (!node) return out;
  if (isLeaf(node)) out.push(node.pane);
  else for (const c of node.children) leaves(c, out);
  return out;
}

export function findWindow(state, id) {
  return state.windows.find((w) => w.id === id) || null;
}

export function currentWindow(state) {
  return findWindow(state, state.current);
}

export function windowOfPane(state, pane) {
  return state.windows.find((w) => leaves(w.root).includes(pane)) || null;
}

// ---------------------------------------------------------------- stage 14: last window / pane
// Every operation that changes the current window or a window's active pane goes through these two,
// so lastWindow / lastWorkspace / lastActive always follow, on the hub and in the browser alike.
// Both work on a clone (s, win are already copies).

function setCurrent(s, id) {
  if (id === s.current) return;
  const was = findWindow(s, s.current);
  const now = findWindow(s, id);
  if (was) {
    s.lastWindow = was.id;
    if (now && was.workspace !== now.workspace) s.lastWorkspace = was.workspace;
  }
  s.current = id;
}

function setActive(win, pane) {
  if (win.active !== pane && leaves(win.root).includes(win.active)) win.lastActive = win.active;
  win.active = pane;
}

// Drops a lastWindow / lastWorkspace / lastActive that no longer points at a window, a workspace
// with windows or a pane of its window, or that is the current one itself.
function tidyLast(s) {
  const cur = findWindow(s, s.current);
  if (!Number.isInteger(s.lastWindow) || s.lastWindow === s.current || !findWindow(s, s.lastWindow)) delete s.lastWindow;
  if (typeof s.lastWorkspace !== 'string' || !cur || s.lastWorkspace === cur.workspace
    || !s.windows.some((w) => w.workspace === s.lastWorkspace)) delete s.lastWorkspace;
  for (const w of s.windows) {
    if (!Number.isInteger(w.lastActive) || w.lastActive === w.active || !leaves(w.root).includes(w.lastActive)) delete w.lastActive;
  }
  return s;
}

const copyField = (dst, src, key) => { if (src[key] === undefined) delete dst[key]; else dst[key] = src[key]; };

export const NO_LAST_WINDOW = 'no last window';
export const NO_LAST_PANE = 'no last pane';

// last-window (Ctrl+B l): the last window becomes current, and the current one the last. The same
// state object comes back when there is no last window.
export function lastWindow(state) {
  const id = state.lastWindow;
  if (id === state.current || !findWindow(state, id)) return state;
  const s = clone(state);
  setCurrent(s, id);
  return s;
}

// last-pane (Ctrl+B ;): the window's last active pane becomes its active pane (zoom off, as a
// select-pane). The current window does not change. The same state comes back when there is none.
export function lastPane(state, windowId) {
  const win = findWindow(state, windowId);
  if (!win || win.lastActive === win.active || !leaves(win.root).includes(win.lastActive)) return state;
  const s = clone(state);
  const w = findWindow(s, windowId);
  setActive(w, w.lastActive);
  w.zoom = false;
  return s;
}

// swap-window: the two windows trade places in the list (their indexes). Ids, panes and the
// current window stay; the command decides which window is current afterwards.
export function swapWindows(state, idA, idB) {
  const a = state.windows.findIndex((w) => w.id === idA);
  const b = state.windows.findIndex((w) => w.id === idB);
  if (a < 0 || b < 0) throw new Error('no such window');
  if (a === b) return state;
  const s = clone(state);
  [s.windows[a], s.windows[b]] = [s.windows[b], s.windows[a]];
  return s;
}

// move-window: the window moves to place `targetIndex` (0-based, in the list) and the windows
// between shift by one. Window indexes never have gaps in qmux.
export function moveWindow(state, id, targetIndex) {
  const from = state.windows.findIndex((w) => w.id === id);
  if (from < 0) throw new Error('no such window');
  if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= state.windows.length) {
    throw new Error(`window place must be from 0 to ${state.windows.length - 1}`);
  }
  if (from === targetIndex) return state;
  const s = clone(state);
  const [w] = s.windows.splice(from, 1);
  s.windows.splice(targetIndex, 0, w);
  return s;
}

// The workspaces that have windows: those in `known` (the hub's order) first, then any other in the
// order their first window appears.
export function workspaceOrder(state, known = []) {
  const has = new Set(state.windows.map((w) => w.workspace));
  const out = known.filter((ws) => has.has(ws));
  for (const w of state.windows) if (!out.includes(w.workspace)) out.push(w.workspace);
  return out;
}

// switch-client: makes a window of `workspace` current: the last window when it is there (so
// switch-client -l returns to the very window it left), else the workspace's first window. The same
// state comes back when the workspace has no windows or holds the current window already.
export function selectWorkspace(state, workspace) {
  const cur = currentWindow(state);
  if (cur && cur.workspace === workspace) return state;
  const last = findWindow(state, state.lastWindow);
  const win = last && last.workspace === workspace ? last : state.windows.find((w) => w.workspace === workspace);
  if (!win) return state;
  const s = clone(state);
  setCurrent(s, win.id);
  return s;
}

export function addWindow(state, { pane, workspace, name = '' }) {
  const s = clone(state);
  const id = s.nextId++;
  s.windows.push({ id, name, workspace, root: { pane }, active: pane, zoom: false });
  setCurrent(s, id);
  return s;
}

function splitNode(node, target, pane, dir, frac) {
  if (isLeaf(node)) {
    return node.pane === target ? { dir, children: [node, { pane }], sizes: [1 - frac, frac] } : node;
  }
  const i = node.children.findIndex((c) => isLeaf(c) && c.pane === target);
  if (i >= 0 && node.dir === dir) {
    const share = node.sizes[i];
    node.children.splice(i + 1, 0, { pane });
    node.sizes.splice(i, 1, share * (1 - frac), share * frac);
    return node;
  }
  node.children = node.children.map((c) => splitNode(c, target, pane, dir, frac));
  return node;
}

// Splits `target` and puts the new `pane` after it (right of it for 'row', below it for 'col').
// frac is the new pane's share of the split space (split-window -p), 0.5 by default.
export function splitPane(state, target, pane, dir, frac = 0.5) {
  if (dir !== 'row' && dir !== 'col') throw new Error('dir must be row or col');
  const f = Math.min(Math.max(Number(frac) || 0.5, MIN_SIZE), 1 - MIN_SIZE);
  const s = clone(state);
  const win = windowOfPane(s, target);
  if (!win) throw new Error(`pane ${target} is not in any window`);
  win.root = splitNode(win.root, target, pane, dir, f);
  setActive(win, pane);
  win.zoom = false;
  setCurrent(s, win.id);
  return s;
}

function removeNode(node, pane) {
  if (isLeaf(node)) return node.pane === pane ? null : node;
  const kids = [];
  const sizes = [];
  node.children.forEach((c, i) => {
    const r = removeNode(c, pane);
    if (r) { kids.push(r); sizes.push(node.sizes[i]); }
  });
  if (kids.length === 0) return null;
  if (kids.length === 1) return kids[0];
  const sum = sizes.reduce((a, b) => a + b, 0);
  return { dir: node.dir, children: kids, sizes: sizes.map((x) => x / sum) };
}

// When the current window goes away (kill-window, Ctrl+B &, or its last pane closes), focus goes
// back to the last window like tmux, as long as that one is still open; otherwise to the window
// that now has the closed one's index (or the one before it, at the end). tidyLast then drops the
// lastWindow that has just become current.
function dropEmptyWindows(s, prevIndex) {
  s.windows = s.windows.filter((w) => w.root);
  if (!findWindow(s, s.current)) {
    if (Number.isInteger(s.lastWindow) && findWindow(s, s.lastWindow)) {
      s.current = s.lastWindow;
      return s;
    }
    const i = Math.min(Math.max(prevIndex, 0), s.windows.length - 1);
    s.current = s.windows.length ? s.windows[i].id : null;
  }
  return s;
}

// Removes a pane everywhere; empty splits collapse and empty windows disappear.
export function removePane(state, pane) {
  const s = clone(state);
  const prevIndex = s.windows.findIndex((w) => w.id === s.current);
  for (const win of s.windows) {
    const before = leaves(win.root);
    if (!before.includes(pane)) continue;
    const { panes } = computeRects(win.root);
    win.root = removeNode(win.root, pane);
    if (!win.root) continue;
    if (win.active === pane) {
      // Focus the nearest remaining pane, like tmux.
      const gone = panes.find((r) => r.pane === pane);
      const cx = gone.x + gone.w / 2;
      const cy = gone.y + gone.h / 2;
      let best = null;
      for (const r of computeRects(win.root).panes) {
        const d = Math.hypot(r.x + r.w / 2 - cx, r.y + r.h / 2 - cy);
        if (!best || d < best.d) best = { pane: r.pane, d };
      }
      win.active = best.pane;
    }
    if (leaves(win.root).length === 1) win.zoom = false;
  }
  return tidyLast(dropEmptyWindows(s, prevIndex));
}

// Fractional rectangles (0..1 of the window) for panes, and the gutters between siblings.
// A gutter carries the box of its split node so a drag can be turned into a fraction.
export function computeRects(root) {
  const panes = [];
  const gutters = [];
  (function walk(node, x, y, w, h, path) {
    if (isLeaf(node)) { panes.push({ pane: node.pane, x, y, w, h }); return; }
    let off = 0;
    node.children.forEach((c, i) => {
      const sz = node.sizes[i];
      if (node.dir === 'row') walk(c, x + off * w, y, sz * w, h, [...path, i]);
      else walk(c, x, y + off * h, w, sz * h, [...path, i]);
      off += sz;
      if (i < node.children.length - 1) {
        gutters.push({ path, index: i, dir: node.dir, at: node.dir === 'row' ? x + off * w : y + off * h, x, y, w, h });
      }
    });
  })(root, 0, 0, 1, 1, []);
  return { panes, gutters };
}

// Moves the boundary after child `index` of the split at `path` to `frac` (0..1 inside that split).
export function setBoundary(state, windowId, path, index, frac) {
  const s = clone(state);
  const win = findWindow(s, windowId);
  if (!win) return state;
  let node = win.root;
  for (const i of path) {
    if (isLeaf(node) || !node.children[i]) return state;
    node = node.children[i];
  }
  if (isLeaf(node) || index < 0 || index >= node.children.length - 1) return state;
  const before = node.sizes.slice(0, index).reduce((a, b) => a + b, 0);
  const pair = node.sizes[index] + node.sizes[index + 1];
  if (pair < 2 * MIN_SIZE) return state;
  const a = Math.min(Math.max(frac - before, MIN_SIZE), pair - MIN_SIZE);
  node.sizes[index] = a;
  node.sizes[index + 1] = pair - a;
  return s;
}

// The pane next to `pane` in a direction ('left' | 'right' | 'up' | 'down'), or null.
export function neighbor(state, windowId, pane, direction) {
  const win = findWindow(state, windowId);
  if (!win) return null;
  const { panes } = computeRects(win.root);
  const cur = panes.find((r) => r.pane === pane);
  if (!cur) return null;
  const eps = 1e-6;
  const overlap = (a0, a1, b0, b1) => Math.min(a1, b1) - Math.max(a0, b0);
  let best = null;
  for (const r of panes) {
    if (r.pane === pane) continue;
    let dist;
    let ov;
    if (direction === 'left') { dist = cur.x - (r.x + r.w); ov = overlap(cur.y, cur.y + cur.h, r.y, r.y + r.h); }
    else if (direction === 'right') { dist = r.x - (cur.x + cur.w); ov = overlap(cur.y, cur.y + cur.h, r.y, r.y + r.h); }
    else if (direction === 'up') { dist = cur.y - (r.y + r.h); ov = overlap(cur.x, cur.x + cur.w, r.x, r.x + r.w); }
    else if (direction === 'down') { dist = r.y - (cur.y + cur.h); ov = overlap(cur.x, cur.x + cur.w, r.x, r.x + r.w); }
    else return null;
    if (dist < -eps || ov <= eps) continue;
    if (!best || dist < best.dist - eps || (Math.abs(dist - best.dist) <= eps && ov > best.ov)) best = { pane: r.pane, dist, ov };
  }
  return best ? best.pane : null;
}

export function selectPane(state, pane) {
  const s = clone(state);
  const win = windowOfPane(s, pane);
  if (!win) return state;
  setActive(win, pane);
  if (win.zoom) win.zoom = false;
  setCurrent(s, win.id);
  return s;
}

export function selectWindow(state, id) {
  if (!findWindow(state, id)) return state;
  const s = clone(state);
  setCurrent(s, id);
  return s;
}

export function cycleWindow(state, delta) {
  if (!state.windows.length) return state;
  const i = state.windows.findIndex((w) => w.id === state.current);
  const n = state.windows.length;
  return selectWindow(state, state.windows[(((i < 0 ? 0 : i) + delta) % n + n) % n].id);
}

export function toggleZoom(state, windowId) {
  const s = clone(state);
  const win = findWindow(s, windowId);
  if (!win || leaves(win.root).length < 2) return state;
  win.zoom = !win.zoom;
  return s;
}

// Ctrl+B z and resize-pane -Z (stage 13: one function for both, so they behave the same): toggles
// the zoom of the window that holds `pane`. Zooming in makes `pane` the window's active pane (tmux
// zooms the target pane); zooming out keeps the active pane. The current window does not change.
// A window with one pane is returned unchanged (nothing to zoom; both say ZOOM_ONE).
export const ZOOM_ONE = 'zoom needs two panes in the window';
export function zoomPane(state, pane) {
  const s = clone(state);
  const win = windowOfPane(s, pane);
  if (!win || leaves(win.root).length < 2) return state;
  if (!win.zoom) setActive(win, pane);
  win.zoom = !win.zoom;
  return s;
}

// The -d flag of split-window / join-pane / new-window / break-pane (stage 13): the command must not
// change the current window, nor the active pane of the window it worked in. `next` is the state
// after the command; `before` the state it started from; windowIds the windows whose active pane is
// kept (when that pane is still in the window).
// Stage 14: what stays also keeps its last window / last workspace / last pane as they were, since
// -d never moved the focus.
export function keepFocus(before, next, windowIds = []) {
  const s = clone(next);
  if (findWindow(s, before.current)) {
    s.current = before.current;
    copyField(s, before, 'lastWindow');
    copyField(s, before, 'lastWorkspace');
  }
  for (const id of windowIds) {
    const was = findWindow(before, id);
    const now = findWindow(s, id);
    if (was && now && leaves(now.root).includes(was.active)) {
      now.active = was.active;
      copyField(now, was, 'lastActive');
    }
  }
  return tidyLast(s);
}

// restore-layout (stage 13): a new window that holds a whole tree of panes at once (root is a Node
// whose panes already exist). The current window changes only with select: true.
export function addWindowTree(state, { root, workspace, name = '', active, zoom = false, layout, sync, monitorActivity, monitorSilence }, { select = false } = {}) {
  const ids = leaves(root);
  if (!ids.length) throw new Error('a window needs at least one pane');
  const s = clone(state);
  const id = s.nextId++;
  s.windows.push({
    id, name: String(name).slice(0, 60), workspace, root: clone(root),
    active: ids.includes(active) ? active : ids[0],
    zoom: zoom === true && ids.length > 1,
    ...(LAYOUTS.includes(layout) ? { layout } : {}),
    ...(sync === true ? { sync: true } : {}),
    ...(monitorActivity === true ? { monitorActivity: true } : {}),
    ...(silenceOf({ monitorSilence }) ? { monitorSilence } : {}),
  });
  if (select || s.current === null) setCurrent(s, id);
  return s;
}

export function renameWindow(state, windowId, name) {
  const s = clone(state);
  const win = findWindow(s, windowId);
  if (win) win.name = String(name).slice(0, 60);
  return s;
}

// ---------------------------------------------------------------- stage 10: tmux layout commands

// tmux's preset layouts, in the order Ctrl+B Space cycles through them.
export const LAYOUTS = ['even-horizontal', 'even-vertical', 'main-horizontal', 'main-vertical', 'tiled'];
const MAIN_SHARE = 0.6;

const even = (dir, ids) => (ids.length === 1 ? { pane: ids[0] } : { dir, children: ids.map((p) => ({ pane: p })), sizes: ids.map(() => 1 / ids.length) });

// A fresh tree for panes `ids` (in order) arranged as a preset layout. The first pane is the main one.
export function layoutTree(name, ids) {
  if (!ids.length) throw new Error('no panes');
  if (ids.length === 1) return { pane: ids[0] };
  switch (name) {
    case 'even-horizontal': return even('row', ids);
    case 'even-vertical': return even('col', ids);
    case 'main-horizontal': return { dir: 'col', children: [{ pane: ids[0] }, even('row', ids.slice(1))], sizes: [MAIN_SHARE, 1 - MAIN_SHARE] };
    case 'main-vertical': return { dir: 'row', children: [{ pane: ids[0] }, even('col', ids.slice(1))], sizes: [MAIN_SHARE, 1 - MAIN_SHARE] };
    case 'tiled': {
      const cols = Math.ceil(Math.sqrt(ids.length));
      const rows = [];
      for (let i = 0; i < ids.length; i += cols) rows.push(even('row', ids.slice(i, i + cols)));
      return rows.length === 1 ? rows[0] : { dir: 'col', children: rows, sizes: rows.map(() => 1 / rows.length) };
    }
    default: throw new Error(`unknown layout: ${String(name).slice(0, 40)} (${LAYOUTS.join(', ')})`);
  }
}

export function selectLayout(state, windowId, name) {
  const s = clone(state);
  const win = findWindow(s, windowId);
  if (!win) throw new Error('no such window');
  win.root = layoutTree(name, leaves(win.root));
  win.layout = name;
  win.zoom = false;
  return s;
}

// Ctrl+B Space / next-layout: the preset after the window's last one.
export function nextLayout(state, windowId, delta = 1) {
  const win = findWindow(state, windowId);
  if (!win) throw new Error('no such window');
  const i = LAYOUTS.indexOf(win.layout);
  const n = LAYOUTS.length;
  return selectLayout(state, windowId, LAYOUTS[i < 0 ? (delta > 0 ? 0 : n - 1) : (((i + delta) % n) + n) % n]);
}

function mapLeaves(node, fn) {
  if (isLeaf(node)) return { pane: fn(node.pane) };
  return { ...node, children: node.children.map((c) => mapLeaves(c, fn)) };
}

// Swaps two panes' places, in one window or across two. Each window keeps its active pane;
// a window whose active pane moved away follows it to the pane now in that place.
export function swapPanes(state, a, b) {
  if (a === b) return state;
  const s = clone(state);
  const wa = windowOfPane(s, a);
  const wb = windowOfPane(s, b);
  if (!wa || !wb) throw new Error(`pane ${wa ? b : a} is not in any window`);
  const swap = (p) => (p === a ? b : p === b ? a : p);
  for (const w of new Set([wa, wb])) {
    w.root = mapLeaves(w.root, swap);
    if (wa !== wb) {
      w.active = swap(w.active);
      if (w.lastActive !== undefined) w.lastActive = swap(w.lastActive);
    }
    w.zoom = false;
  }
  return tidyLast(s);
}

// The pane before (-1) or after (+1) `pane` in its window, wrapping around (swap-pane -U / -D).
export function siblingPane(state, pane, delta) {
  const win = windowOfPane(state, pane);
  if (!win) return null;
  const ids = leaves(win.root);
  const n = ids.length;
  return ids[(((ids.indexOf(pane) + delta) % n) + n) % n];
}

// rotate-window: every pane moves one place up (-U, delta -1) or down (-D, delta +1).
export function rotateWindow(state, windowId, delta = -1) {
  const s = clone(state);
  const win = findWindow(s, windowId);
  if (!win) throw new Error('no such window');
  const ids = leaves(win.root);
  const n = ids.length;
  if (n < 2) return state;
  let i = 0;
  win.root = mapLeaves(win.root, () => ids[(((i++ - delta) % n) + n) % n]);
  win.zoom = false;
  return s;
}

// resize-pane: moves the edge of `pane` that faces `direction` ('L' | 'R' | 'U' | 'D') by
// `amount` (a fraction of the whole window). An edge with no pane behind it is not moved;
// tmux then moves the opposite edge, and so does this.
export function resizePane(state, pane, direction, amount) {
  const dir = direction === 'L' || direction === 'R' ? 'row' : direction === 'U' || direction === 'D' ? 'col' : null;
  if (!dir) throw new Error('direction must be L, R, U or D');
  const s = clone(state);
  const win = windowOfPane(s, pane);
  if (!win) throw new Error(`pane ${pane} is not in any window`);
  // Ancestors of the pane, deepest first, with each one's extent along the axis.
  const chain = [];
  (function walk(node, ext) {
    if (isLeaf(node)) return node.pane === pane;
    for (let i = 0; i < node.children.length; i++) {
      const childExt = node.dir === dir ? ext * node.sizes[i] : ext;
      if (walk(node.children[i], childExt)) { chain.push({ node, i, ext }); return true; }
    }
    return false;
  })(win.root, 1);
  const grow = direction === 'R' || direction === 'D' ? 1 : -1;
  for (const { node, i, ext } of chain) {
    if (node.dir !== dir || node.children.length < 2) continue;
    const edge = i < node.children.length - 1 ? i : i - 1; // the boundary after child `edge`
    const d = (amount / ext) * grow;
    const pair = node.sizes[edge] + node.sizes[edge + 1];
    const a = Math.min(Math.max(node.sizes[edge] + d, MIN_SIZE), pair - MIN_SIZE);
    node.sizes[edge] = a;
    node.sizes[edge + 1] = pair - a;
    win.zoom = false;
    return s;
  }
  throw new Error(`pane ${pane} has no ${dir === 'row' ? 'left or right' : 'upper or lower'} neighbour to resize against`);
}

// break-pane: takes `pane` out of its window into a new window of its own.
export function breakPane(state, pane, { name = '' } = {}) {
  const win = windowOfPane(state, pane);
  if (!win) throw new Error(`pane ${pane} is not in any window`);
  if (leaves(win.root).length < 2) throw new Error(`pane ${pane} is the only pane in its window`);
  return addWindow(removePane(state, pane), { pane, workspace: win.workspace, name });
}

// join-pane: moves `src` next to `dst` (split dir 'row' or 'col'). Both must be in one workspace.
export function joinPane(state, src, dst, dir, frac = 0.5) {
  if (src === dst) throw new Error('source and destination are the same pane');
  const ws = windowOfPane(state, src);
  const wd = windowOfPane(state, dst);
  if (!ws) throw new Error(`pane ${src} is not in any window`);
  if (!wd) throw new Error(`pane ${dst} is not in any window`);
  if (ws.workspace !== wd.workspace) throw new Error(`pane ${src} is in workspace ${ws.workspace}, pane ${dst} in ${wd.workspace}`);
  return splitPane(removePane(state, src), dst, src, dir, frac);
}

// ---------------------------------------------------------------- stage 11: synchronize-panes

// Window option synchronize-panes: on = true, off = false. The flag is left out when off.
export function setSync(state, windowId, on) {
  const s = clone(state);
  const win = findWindow(s, windowId);
  if (!win) throw new Error('no such window');
  if (on) win.sync = true; else delete win.sync;
  return s;
}

// Window options monitor-activity (on = true) and monitor-silence (whole seconds, 0 = off). Both are
// left out of the window when off; the hub flags the window (src/monitor.js), the layout never does.
export const MONITOR_SILENCE_MAX = 86400;

export function setMonitorActivity(state, windowId, on) {
  const s = clone(state);
  const win = findWindow(s, windowId);
  if (!win) throw new Error('no such window');
  if (on) win.monitorActivity = true; else delete win.monitorActivity;
  return s;
}

export function setMonitorSilence(state, windowId, seconds) {
  const n = Number(seconds);
  if (!Number.isInteger(n) || n < 0 || n > MONITOR_SILENCE_MAX) throw new Error(`monitor-silence must be a whole number of seconds from 0 to ${MONITOR_SILENCE_MAX}`);
  const s = clone(state);
  const win = findWindow(s, windowId);
  if (!win) throw new Error('no such window');
  if (n > 0) win.monitorSilence = n; else delete win.monitorSilence;
  return s;
}

// A window's monitor-silence in seconds; 0 when off or not a valid value.
export function silenceOf(win) {
  const n = win ? win.monitorSilence : undefined;
  return Number.isInteger(n) && n > 0 && n <= MONITOR_SILENCE_MAX ? n : 0;
}

// The panes an input aimed at `pane` reaches: every pane of its window while the window is
// synchronized (the aimed pane first, each pane once), else the pane alone.
export function syncTargets(state, pane) {
  const win = windowOfPane(state, pane);
  if (!win || win.sync !== true) return [pane];
  return [pane, ...leaves(win.root).filter((p) => p !== pane)];
}

function cleanNode(n, alive, seen, depth) {
  if (!n || typeof n !== 'object' || Array.isArray(n) || depth > MAX_DEPTH) return null;
  if ('pane' in n) {
    const p = n.pane;
    if (!Number.isInteger(p) || p < 1 || (alive && !alive.has(p)) || seen.has(p)) return null;
    seen.add(p);
    return { pane: p };
  }
  if ((n.dir !== 'row' && n.dir !== 'col') || !Array.isArray(n.children)) return null;
  const kids = [];
  const sizes = [];
  n.children.slice(0, 32).forEach((c, i) => {
    const k = cleanNode(c, alive, seen, depth + 1);
    if (!k) return;
    kids.push(k);
    const sz = Array.isArray(n.sizes) ? Number(n.sizes[i]) : NaN;
    sizes.push(Number.isFinite(sz) && sz > 0 ? sz : 1);
  });
  if (!kids.length) return null;
  if (kids.length === 1) return kids[0];
  const sum = sizes.reduce((a, b) => a + b, 0);
  return { dir: n.dir, children: kids, sizes: sizes.map((x) => x / sum) };
}

// Rebuilds a layout received from a client: keeps only well-formed parts, panes that exist
// (when `alive` is given) and the first occurrence of each pane.
export function sanitizeLayout(raw, alive) {
  const out = emptyLayout();
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.windows)) return out;
  const seen = new Set();
  let maxId = 0;
  for (const w of raw.windows.slice(0, MAX_WINDOWS)) {
    if (!w || typeof w !== 'object') continue;
    if (!Number.isInteger(w.id) || w.id < 1 || out.windows.some((x) => x.id === w.id)) continue;
    const root = cleanNode(w.root, alive, seen, 0);
    if (!root) continue;
    const ps = leaves(root);
    out.windows.push({
      id: w.id,
      name: typeof w.name === 'string' ? w.name.slice(0, 60) : '',
      workspace: typeof w.workspace === 'string' ? w.workspace.slice(0, 40) : '',
      root,
      active: ps.includes(w.active) ? w.active : ps[0],
      zoom: w.zoom === true && ps.length > 1,
      ...(LAYOUTS.includes(w.layout) ? { layout: w.layout } : {}),
      ...(w.sync === true ? { sync: true } : {}),
      ...(w.monitorActivity === true ? { monitorActivity: true } : {}),
      ...(silenceOf(w) ? { monitorSilence: silenceOf(w) } : {}),
      ...(Number.isInteger(w.lastActive) ? { lastActive: w.lastActive } : {}),
    });
    maxId = Math.max(maxId, w.id);
  }
  out.current = out.windows.some((w) => w.id === raw.current) ? raw.current : (out.windows[0] ? out.windows[0].id : null);
  const next = Number.isInteger(raw.nextId) ? Math.min(raw.nextId, 1e6) : 1;
  out.nextId = Math.max(maxId + 1, next);
  // Stage 14: kept only when they point at a window / a workspace with windows / a pane of the
  // window, and are not the current one (tidyLast).
  if (Number.isInteger(raw.lastWindow)) out.lastWindow = raw.lastWindow;
  if (typeof raw.lastWorkspace === 'string') out.lastWorkspace = raw.lastWorkspace.slice(0, 40);
  return tidyLast(out);
}
