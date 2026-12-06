// Pure helpers for the browser UI. No DOM here, so the tests can run them in Node.
import { leaves, computeRects, addWindow } from './layout.js';

// Right drawer tabs by workspace type (see docs/DESIGN.md, section 4).
const DRAWER_TABS = {
  general: [
    { id: 'preview', label: 'Preview', note: 'A local dev server page on 127.0.0.1 or localhost, live in the drawer.' },
    { id: 'diff', label: 'Git Diff', note: 'Read-only working tree changes of this workspace\'s PC folder, masked by redact.js.' },
  ],
  bugbounty: [
    { id: 'burp', label: 'Burp', note: 'Quiet in-scope feed from Burp.' },
    { id: 'signals', label: 'Signals', note: 'Pinned hits from the bugbounty panes and BOLA diff, most severe first.' },
    { id: 'scope', label: 'Scope', note: 'Target and scope lock.' },
  ],
};

export function drawerTabs(type) {
  return DRAWER_TABS[type] || DRAWER_TABS.general;
}

// ---------------------------------------------------------------- preview (stage 9)

// Ports the Preview tab never frames: Burp's proxy and Burp's MCP server. qmux's own port is
// refused too (passed in as hubPort), so the drawer never frames the hub itself.
export const PREVIEW_BLOCKED_PORTS = [8080, 9876];
export const PREVIEW_HOSTS = ['127.0.0.1', 'localhost'];

// The URL for the Preview iframe, or why not: { ok: true, url } | { ok: false, why }.
// Only http://127.0.0.1:<port> and http://localhost:<port>, port 1024-65535, a plain path.
export function previewUrl({ host = '127.0.0.1', port, path = '/' } = {}, hubPort) {
  if (!PREVIEW_HOSTS.includes(host)) return { ok: false, why: 'host must be 127.0.0.1 or localhost' };
  const p = typeof port === 'string' ? (/^\d{1,5}$/.test(port.trim()) ? Number(port.trim()) : NaN) : port;
  if (!Number.isInteger(p) || p < 1024 || p > 65535) return { ok: false, why: 'port must be 1024-65535' };
  if (p === Number(hubPort)) return { ok: false, why: `port ${p} is qmux itself` };
  if (PREVIEW_BLOCKED_PORTS.includes(p)) return { ok: false, why: `port ${p} is reserved for Burp` };
  let rel = typeof path === 'string' ? path.trim() : '';
  if (rel === '') rel = '/';
  if (!rel.startsWith('/') || rel.startsWith('//') || rel.length > 512 || /[\\\s\x00-\x1f\x7f]/.test(rel)) {
    return { ok: false, why: 'path must start with a single / and hold no spaces or backslashes' };
  }
  const origin = `http://${host}:${p}`;
  let u;
  try { u = new URL(rel, origin); } catch { return { ok: false, why: 'not a valid path' }; }
  if (u.origin !== origin || u.username || u.password) return { ok: false, why: 'path must stay on the same host and port' };
  return { ok: true, url: u.href };
}

// The name shown for a window: its own name, else the title of its active pane.
export function windowLabel(win, titleOf) {
  if (!win) return '';
  if (win.name) return win.name;
  const t = titleOf(win.active);
  return t || `window ${win.id}`;
}

// tmux-like window list for the status line: "0:pwsh* 1:bash#". base: set-option base-index.
// alertOf(windowId) -> { activity, silence } | null (stage 11 monitor flags; never on the current one).
export function statusWindows(layout, titleOf, max = 24, base = 0, alertOf = () => null) {
  return layout.windows.map((w, i) => {
    let label = windowLabel(w, titleOf);
    if (label.length > max) label = label.slice(0, max - 1) + '~';
    const cur = w.id === layout.current;
    return `${i + base}:${label}${cur ? '*' : ''}${w.zoom ? 'Z' : ''}${cur ? '' : alertMarks(alertOf(w.id))}`;
  }).join(' ');
}

// tmux's window alert flags (stage 11): # activity (monitor-activity), ~ silence (monitor-silence).
export function alertMarks(a) {
  return a && typeof a === 'object' ? `${a.activity === true ? '#' : ''}${a.silence === true ? '~' : ''}` : '';
}

// The tooltip for a window's alert marks.
export function alertTitle(a) {
  const parts = [];
  if (a && a.activity === true) parts.push('# activity: a pane of this window wrote output (monitor-activity)');
  if (a && a.silence === true) parts.push('~ silence: no output for the monitor-silence time');
  return parts.length ? `${parts.join('; ')}. Selecting the window clears it.` : '';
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

// Panes the hub knows about that no window shows yet. A popup pane (stage 11) is never one: it
// floats over the page and never goes into a window.
export function orphanPanes(layout, infos) {
  const shown = new Set(layout.windows.flatMap((w) => leaves(w.root)));
  return infos.filter((p) => !shown.has(p.id) && p.popup !== true).map((p) => p.id);
}

// ---------------------------------------------------------------- display-popup (stage 11)

export const POPUP_MIN = 20;
export const POPUP_MAX = 95;
export const POPUP_DEFAULT = { w: 80, h: 60 };

// A popup width or height in percent of the page: 80, '80' or '80%', clamped to 20-95 and rounded.
// undefined gives def. -> a whole number, or null when the value is not a number at all.
export function popupPercent(v, def) {
  if (v === undefined) return popupPercent(def, 50);
  const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim().replace(/%$/, '') : '';
  if (!/^\d{1,6}(\.\d+)?$/.test(s)) return null;
  return Math.min(POPUP_MAX, Math.max(POPUP_MIN, Math.round(Number(s))));
}

// Where the popup box goes, centred, in percent of the page: { left, top, width, height }.
export function popupRect(w, h) {
  const width = popupPercent(w, POPUP_DEFAULT.w) ?? POPUP_DEFAULT.w;
  const height = popupPercent(h, POPUP_DEFAULT.h) ?? POPUP_DEFAULT.h;
  return { left: (100 - width) / 2, top: (100 - height) / 2, width, height };
}

// The size a popup pane starts at, from the cells of the window behind it (the page fits it later).
export function popupCells(stage, w, h) {
  const cols = Number(stage && stage.cols) > 0 ? Number(stage.cols) : 120;
  const rows = Number(stage && stage.rows) > 0 ? Number(stage.rows) : 32;
  return { cols: Math.max(20, Math.round((cols * w) / 100)), rows: Math.max(5, Math.round((rows * h) / 100)) };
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

// A pane's host tag. Stage 12.2: any remote host id shows as its id in upper case (vps -> VPS), so a
// [VPS] pane is never tagged [PC]; stage 12.3 takes the labels and colours from hello.hosts.
export function hostTag(host) {
  if (host === 'mac') return 'MAC';
  return typeof host === 'string' && /^[a-z][a-z0-9-]{0,15}$/.test(host) ? host.toUpperCase().slice(0, 8) : 'PC';
}

// synchronize-panes (stage 11): the badge for a window, or null when it is not synchronized.
// A window that holds both [PC] and [MAC] panes gets a warning: every key reaches both machines.
// hostOf(paneId) -> 'pc' | 'mac' | undefined. -> { text, short, cls: 'on' | 'warn', title }
export function syncBadge(win, hostOf) {
  if (!win || win.sync !== true) return null;
  const ids = leaves(win.root);
  const hosts = new Set(ids.map((id) => hostOf(id)).filter(Boolean));
  const n = `${ids.length} pane${ids.length === 1 ? '' : 's'}`;
  if (hosts.has('pc') && hosts.has('mac')) {
    return { text: 'SYNC [PC+MAC]', short: 'S!', cls: 'warn', title: `synchronize-panes on: typing goes to all ${n}, on the PC and the Mac` };
  }
  return { text: 'SYNC', short: 'S', cls: 'on', title: `synchronize-panes on: typing goes to all ${n}` };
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

// ---------------------------------------------------------------- signals board (stage 8)

// Most severe first (lowest rank), newest first within a rank: the hub's SignalBoard.list() order.
export function sortSignals(entries) {
  return [...(entries || [])].sort((a, b) => (a.rank ?? 10) - (b.rank ?? 10) || b.n - a.n);
}

// Adds a batch from the hub to the list: no repeats (by entry number), sorted, at most `max`;
// when full the least severe entries go first, the oldest of those.
export function mergeSignals(list, incoming, max = 300) {
  const byN = new Map((list || []).map((e) => [e.n, e]));
  for (const e of incoming || []) if (e && Number.isFinite(e.n)) byN.set(e.n, e);
  return sortSignals([...byN.values()]).slice(0, max);
}

// Entry numbers never repeat while the hub runs, so "read" is the highest number seen in the tab.
export function unreadCount(entries, readUpTo) {
  return (entries || []).filter((e) => e.n > (readUpTo || 0)).length;
}

export function maxSignal(entries) {
  return (entries || []).reduce((m, e) => Math.max(m, e.n || 0), 0);
}

// Row colour by rank: secret leak, BOLA and exposure are bad; up to server errors warn; the rest is surface.
export function signalClass(rank) {
  const r = Number.isFinite(rank) ? rank : 10;
  return r <= 2 ? 'bad' : r <= 7 ? 'warn' : 'off';
}

// Where an entry came from, for its row: "pane 3 [MAC]" or "BOLA diff".
export function signalWhere(e) {
  if (!e) return '';
  if (e.source === 'bola') return 'BOLA diff';
  if (e.pane === null || e.pane === undefined) return e.source || '-';
  return `pane ${e.pane} [${hostTag(e.host)}]`;
}

// Status line of the last shortlist hand-off for the Scope tab: { text, cls }.
export function shortlistLine(r) {
  if (!r) return { text: 'not synced in this session', cls: 'off' };
  if (r.pending) return { text: 'syncing...', cls: 'warn' };
  const at = typeof r.at === 'string' ? r.at.slice(11, 19) : '';
  if (r.ok) {
    const what = `${r.items ?? '?'} item${r.items === 1 ? '' : 's'}, ${r.bytes ?? '?'} bytes`;
    return { text: `${r.changed ? 'synced' : 'unchanged'} (${what})${at ? ` at ${at}` : ''}`, cls: 'ok' };
  }
  if (r.missing) return { text: `no shortlist.json on the Mac yet${at ? ` (${at})` : ''}`, cls: 'warn' };
  return { text: `failed: ${r.error || 'unknown error'}${at ? ` (${at})` : ''}`, cls: 'bad' };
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

// Ctrl+B : history (stage 11): set-buffer / setb lines carry buffer data, so they are never kept
// in the browser's localStorage. Quotes and backslashes in the command word do not hide it.
const NO_HISTORY = new Set(['set-buffer', 'setb']);
export function keepInHistory(line) {
  const first = String(line).trim().split(/\s+/)[0].replace(/["'\\]/g, '');
  return Boolean(first) && !NO_HISTORY.has(first);
}

// choose-buffer (stage 11): the selection after the list changed, kept on the same name when it
// is still there, else on the same place.
export function keepBufferSel(list, name, index = 0) {
  if (!list.length) return { name: null, index: 0 };
  const i = list.findIndex((b) => b.name === name);
  const at = i >= 0 ? i : Math.max(0, Math.min(index, list.length - 1));
  return { name: list[at].name, index: at };
}
