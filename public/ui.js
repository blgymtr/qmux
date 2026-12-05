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
    { id: 'scope', label: 'Scope', note: 'Target and scope lock.' },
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

// ---------------------------------------------------------------- target and scope bar (stage 6)

// MAC state for the top bar: the reverse tunnel when the hub runs one, else the [MAC] panes.
export function macState(panes, tunnel) {
  if (tunnel) return { up: 'UP', connecting: 'CONNECTING', down: 'DOWN' }[tunnel.state] || null;
  const mac = (panes || []).filter((p) => p.host === 'mac' && p.state !== 'exited');
  if (mac.some((p) => p.state !== 'reconnecting')) return 'UP';
  return mac.length ? 'DOWN' : null;
}

const upDown = (up, optional) => (up === true ? ['UP', 'ok'] : up === false ? ['DOWN', optional ? 'off' : 'bad'] : ['?', 'off']);

// qmux is a general terminal first: the target bar exists only while a bugbounty workspace is
// active. In home and every general workspace it is gone and the stage takes its height.
export function showTargetBar(workspaceType) {
  return workspaceType === 'bugbounty';
}

// Segments of the top bar, left to right: { key, text, cls (ok | warn | bad | off), title }.
export function barSegments({ target, status, mac }) {
  const out = [];
  if (!target) {
    out.push({ key: 'scope', text: 'SCOPE: -', cls: 'off', title: 'no target selected' });
  } else {
    const s = target.scope;
    out.push(target.hasScope
      ? { key: 'scope', text: 'SCOPE: LOCKED', cls: 'ok', title: `${s.hosts} hosts, ${s.wildcards} wildcards, ${s.outOfScope} out of scope, ${s.pathOnly} path-only` }
      : { key: 'scope', text: 'SCOPE: NONE', cls: 'bad', title: 'scope.txt missing: every host is out of scope' });
    const r = target.rules;
    out.push({ key: 'rps', text: `RPS: ${r.maxRPS}/s`, cls: 'ok', title: r.notes || `tools throttle to ${r.maxRPS}/s` });
    out.push(r.automatedAllowed
      ? { key: 'auto', text: 'AUTO: OK', cls: 'ok', title: 'rules.md does not forbid automated tooling' }
      : { key: 'auto', text: 'AUTO: MANUAL ONLY', cls: 'bad', title: 'rules.md forbids automated tooling' });
  }
  const m = mac || null;
  out.push({ key: 'mac', text: `MAC: ${m || '-'}`, cls: m === 'UP' ? 'ok' : m === 'CONNECTING' ? 'warn' : m ? 'bad' : 'off', title: 'link to the Mac' });
  if (status) {
    const seg = (key, label, entry, optional, what) => {
      const [v, cls] = upDown(entry.up, optional);
      out.push({ key, text: `${label} ${entry.port}: ${v}`, cls, title: `${what} on 127.0.0.1:${entry.port}` });
    };
    seg('burp', 'BURP', status.burp, false, 'Burp proxy');
    seg('mcp', 'MCP', status.burpMcp, false, 'Burp MCP server');
    seg('cb', 'CB', status.cyberBase, true, 'cyber-base server (may be offline)');
    if (status.localAi) {
      const [v, cls] = upDown(status.localAi.up, false);
      out.push({ key: 'ai', text: `LOCAL-AI: ${v}${status.localAi.api ? ` (${status.localAi.api})` : ''}`, cls, title: status.localAi.url });
    }
  }
  return out;
}
