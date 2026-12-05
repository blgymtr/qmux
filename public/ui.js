// Pure helpers for the browser UI. No DOM here, so the tests can run them in Node.
import { leaves, computeRects, addWindow } from './layout.js';

// Right drawer tabs by workspace type (see docs/DESIGN.md, section 4).
const DRAWER_TABS = {
  general: [
    { id: 'preview', label: 'Preview', note: 'A local dev server page. Arrives with the drawer stage.' },
    { id: 'diff', label: 'Git Diff', note: 'Working tree changes of this workspace. Arrives with the drawer stage.' },
  ],
  bugbounty: [
    { id: 'burp', label: 'Burp', note: 'Quiet in-scope feed. Arrives in stage 7.' },
    { id: 'signals', label: 'Signals', note: 'Pinned hits from every pane. Arrives in stage 8.' },
    { id: 'scope', label: 'Scope', note: 'Target and scope lock. Arrives in stage 6.' },
  ],
};

export function drawerTabs(type) {
  return DRAWER_TABS[type] || DRAWER_TABS.general;
}

// The name shown for a window: its own name, else the title of its active pane.
export function windowLabel(win, titleOf) {
  if (!win) return '';
  if (win.name) return win.name;
  const t = titleOf(win.active);
  return t || `window ${win.id}`;
}

// tmux-like window list for the status line: "0:pwsh* 1:bash".
export function statusWindows(layout, titleOf, max = 24) {
  return layout.windows.map((w, i) => {
    let label = windowLabel(w, titleOf);
    if (label.length > max) label = label.slice(0, max - 1) + '~';
    return `${i}:${label}${w.id === layout.current ? '*' : ''}${w.zoom ? 'Z' : ''}`;
  }).join(' ');
}

// Where every pane of a window goes on the stage, honouring zoom.
// Returns { panes: [{pane, x, y, w, h}], gutters } in 0..1 fractions; zoom hides the gutters.
export function stageRects(win) {
  if (!win) return { panes: [], gutters: [] };
  if (win.zoom) return { panes: [{ pane: win.active, x: 0, y: 0, w: 1, h: 1 }], gutters: [] };
  return computeRects(win.root);
}

// The size to ask for a new pane made by splitting a pane of cols x rows.
export function splitSize(cols, rows, dir) {
  const c = Math.max(2, Number(cols) || 100);
  const r = Math.max(2, Number(rows) || 30);
  return dir === 'row' ? { cols: Math.max(2, Math.floor((c - 1) / 2)), rows: r } : { cols: c, rows: Math.max(2, Math.floor((r - 1) / 2)) };
}

// Panes the hub knows about that no window shows yet.
export function orphanPanes(layout, infos) {
  const shown = new Set(layout.windows.flatMap((w) => leaves(w.root)));
  return infos.filter((p) => !shown.has(p.id)).map((p) => p.id);
}

// Gives every orphan pane a window of its own. Keeps the current window when there was one.
export function adoptOrphans(layout, infos) {
  const current = layout.current;
  let s = layout;
  for (const id of orphanPanes(layout, infos)) {
    const info = infos.find((p) => p.id === id);
    s = addWindow(s, { pane: id, workspace: info.workspace });
  }
  if (current !== null && s !== layout) s = { ...s, current };
  return s;
}

// Decides whether a pane must be resized. `pending` is the last size this client asked for and
// has not seen confirmed yet; asking twice for it would only add traffic.
export function resizeRequest(proposed, info, pending) {
  if (!proposed || !proposed.cols || !proposed.rows || !info || info.state === 'exited') return null;
  if (proposed.cols === info.cols && proposed.rows === info.rows) return null;
  if (pending && pending.cols === proposed.cols && pending.rows === proposed.rows) return null;
  return { cols: proposed.cols, rows: proposed.rows };
}

export function hostTag(host) {
  return host === 'mac' ? 'MAC' : 'PC';
}
