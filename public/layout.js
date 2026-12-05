// Window and split layout, shared by the hub and the browser. Pure functions:
// every operation returns a new state and never touches the one it was given.
//
// state  = { windows: [Window], current: windowId | null, nextId }
// Window = { id, name, workspace, root: Node, active: paneId, zoom: bool }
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

export function addWindow(state, { pane, workspace, name = '' }) {
  const s = clone(state);
  const id = s.nextId++;
  s.windows.push({ id, name, workspace, root: { pane }, active: pane, zoom: false });
  s.current = id;
  return s;
}

function splitNode(node, target, pane, dir) {
  if (isLeaf(node)) {
    return node.pane === target ? { dir, children: [node, { pane }], sizes: [0.5, 0.5] } : node;
  }
  const i = node.children.findIndex((c) => isLeaf(c) && c.pane === target);
  if (i >= 0 && node.dir === dir) {
    const half = node.sizes[i] / 2;
    node.children.splice(i + 1, 0, { pane });
    node.sizes.splice(i, 1, half, half);
    return node;
  }
  node.children = node.children.map((c) => splitNode(c, target, pane, dir));
  return node;
}

// Splits `target` and puts the new `pane` after it (right of it for 'row', below it for 'col').
export function splitPane(state, target, pane, dir) {
  if (dir !== 'row' && dir !== 'col') throw new Error('dir must be row or col');
  const s = clone(state);
  const win = windowOfPane(s, target);
  if (!win) throw new Error(`pane ${target} is not in any window`);
  win.root = splitNode(win.root, target, pane, dir);
  win.active = pane;
  win.zoom = false;
  s.current = win.id;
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

function dropEmptyWindows(s, prevIndex) {
  s.windows = s.windows.filter((w) => w.root);
  if (!findWindow(s, s.current)) {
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
  return dropEmptyWindows(s, prevIndex);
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
  win.active = pane;
  if (win.zoom) win.zoom = false;
  s.current = win.id;
  return s;
}

export function selectWindow(state, id) {
  if (!findWindow(state, id)) return state;
  const s = clone(state);
  s.current = id;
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

export function renameWindow(state, windowId, name) {
  const s = clone(state);
  const win = findWindow(s, windowId);
  if (win) win.name = String(name).slice(0, 60);
  return s;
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
    });
    maxId = Math.max(maxId, w.id);
  }
  out.current = out.windows.some((w) => w.id === raw.current) ? raw.current : (out.windows[0] ? out.windows[0].id : null);
  const next = Number.isInteger(raw.nextId) ? Math.min(raw.nextId, 1e6) : 1;
  out.nextId = Math.max(maxId + 1, next);
  return out;
}
