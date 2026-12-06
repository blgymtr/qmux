// Pure helpers for the browser UI. No DOM here, so the tests can run them in Node.
import { leaves, computeRects, addWindow, syncTargets, windowOfPane, selectPane, selectWindow } from './layout.js';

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

// ---------------------------------------------------------------- hosts (stage 12)
// The hub sends its hosts in hello.hosts as { id, label, color, kind } only (pc first). A badge's
// colour is a name from this fixed palette, mapped to a fixed CSS class (.c-amber, ...): nothing
// the hub sends is ever used as a CSS value. An id the page does not know gets the grey class
// .c-unknown and its id in upper case as label.
export const HOST_COLORS = Object.freeze(['amber', 'teal', 'blue', 'violet', 'rose', 'emerald']);
const HOST_ID_RE = /^[a-z][a-z0-9-]{0,15}$/;
const HOST_LABEL_RE = /^[A-Z0-9-]{1,8}$/;
const PC_HOST = Object.freeze({ id: 'pc', label: 'PC', color: 'blue', kind: 'local' });
const LEGACY_MAC = Object.freeze({ id: 'mac', label: 'MAC', color: 'violet', kind: 'remote' });

// hello.hosts -> Map id -> { id, label, color, kind }, pc first, in the hub's order. Bad entries
// are skipped, a bad label falls back to the id in upper case, a colour outside the palette to null
// (grey). Without a list (a hub older than stage 12) the hosts are [PC] and [MAC], as they were.
export function hostCatalog(list) {
  const out = new Map([['pc', PC_HOST]]);
  if (!Array.isArray(list)) { out.set('mac', LEGACY_MAC); return out; }
  for (const h of list) {
    if (!h || typeof h !== 'object' || typeof h.id !== 'string' || !HOST_ID_RE.test(h.id) || out.has(h.id)) continue;
    const label = typeof h.label === 'string' && HOST_LABEL_RE.test(h.label) && h.label !== 'PC' ? h.label : h.id.toUpperCase().slice(0, 8);
    out.set(h.id, Object.freeze({ id: h.id, label, color: HOST_COLORS.includes(h.color) ? h.color : null, kind: 'remote' }));
  }
  return out;
}

const DEFAULT_HOSTS = hostCatalog(undefined);
const catalogOf = (c) => (c instanceof Map ? c : DEFAULT_HOSTS);

// One host for a badge or a message. No host (an old pane info) is the PC; an id the catalog lacks
// is a remote host labelled with its id in upper case; anything else is "REMOTE", never [PC].
export function hostInfo(id, catalog) {
  const c = catalogOf(catalog);
  if (id === undefined || id === null || id === 'pc') return c.get('pc') || PC_HOST;
  if (c.has(id)) return c.get(id);
  const label = typeof id === 'string' && HOST_ID_RE.test(id) ? id.toUpperCase().slice(0, 8) : 'REMOTE';
  return { id: typeof id === 'string' && HOST_ID_RE.test(id) ? id : '?', label, color: null, kind: 'remote' };
}

// A pane's host label (PC, MAC, VPS, ...) as the page shows it: "[VPS]".
export function hostTag(host, catalog) {
  return hostInfo(host, catalog).label;
}

// The fixed colour class of a host: c-amber ... c-emerald, or c-unknown.
export function hostColorClass(host, catalog) {
  const { color } = hostInfo(host, catalog);
  return `c-${HOST_COLORS.includes(color) ? color : 'unknown'}`;
}

// The class list of a host badge: "host c-violet".
export const hostBadgeClass = (host, catalog) => `host ${hostColorClass(host, catalog)}`;

// Host ids in display order: pc first, then the catalog order, then ids the catalog lacks (a-z).
function orderHosts(ids, catalog) {
  const order = [...catalogOf(catalog).keys()];
  const rank = (id) => { const i = order.indexOf(id); return i < 0 ? order.length : i; };
  return [...ids].sort((a, b) => rank(a) - rank(b) || String(a).localeCompare(String(b)));
}

// How a host is named in a sentence: "the PC", "the Mac" (the built-in labels), else "[VPS]".
const hostWords = (id, catalog) => {
  const h = hostInfo(id, catalog);
  return h.id === 'pc' ? 'the PC' : h.id === 'mac' && h.label === 'MAC' ? 'the Mac' : `[${h.label}]`;
};
const andList = (words) => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`);

// synchronize-panes (stage 11, stage 12 for every host): the badge for a window, or null when it
// is not synchronized. Every key reaches every pane of the window, so a window whose panes run on
// more than one host gets a warning:
//   one host                 -> SYNC (green)
//   two hosts                -> SYNC [PC+VPS], SYNC [MAC+VPS] (labels, pc first, then hello order)
//   more than two hosts      -> SYNC [MIXED]
// The sidebar shows S for SYNC and S! for every warning. hostOf(paneId) -> host id | undefined
// (an unknown pane does not count). -> { text, short, cls: 'on' | 'warn', title }
export function syncBadge(win, hostOf, catalog) {
  if (!win || win.sync !== true) return null;
  const ids = leaves(win.root);
  const hosts = orderHosts(new Set(ids.map((id) => hostOf(id)).filter(Boolean)), catalog);
  const n = `${ids.length} pane${ids.length === 1 ? '' : 's'}`;
  if (hosts.length > 1) {
    const text = hosts.length === 2 ? `SYNC [${hosts.map((h) => hostTag(h, catalog)).join('+')}]` : 'SYNC [MIXED]';
    return { text, short: 'S!', cls: 'warn', title: `synchronize-panes on: typing goes to all ${n}, on ${andList(hosts.map((h) => hostWords(h, catalog)))}` };
  }
  return { text: 'SYNC', short: 'S', cls: 'on', title: `synchronize-panes on: typing goes to all ${n}` };
}

// The new-window profile picker: [{ group: label | null, options: [{ id, text }] }]. Every option is
// tagged with its host label ("[VPS] vps tmux"); when the profiles span more than two hosts they are
// also grouped by host (pc first, then hello order), so a long list stays easy to scan.
export function profileGroups(profiles, catalog) {
  const list = (Array.isArray(profiles) ? profiles : []).filter((p) => p && typeof p.id === 'string');
  const hostOfProfile = (p) => hostInfo(p.host, catalog).id;
  const opt = (p) => ({ id: p.id, text: `[${hostTag(p.host, catalog)}] ${typeof p.label === 'string' && p.label ? p.label : p.id}` });
  const hosts = orderHosts(new Set(list.map(hostOfProfile)), catalog);
  if (hosts.length <= 2) return list.length ? [{ group: null, options: list.map(opt) }] : [];
  return hosts.map((h) => ({ group: hostTag(h, catalog), options: list.filter((p) => hostOfProfile(p) === h).map(opt) }));
}

// ---------------------------------------------------------------- target and scope bar (stage 6)

const LINK_STATES = { up: 'UP', connecting: 'CONNECTING', down: 'DOWN' };

// A remote host's link for the top bar: the reverse tunnel when the hub runs one for that host,
// else its live panes: UP while one of them is connected, DOWN when all of them are reconnecting,
// null without panes.
export function linkState(panes, hostId, tunnel) {
  if (tunnel) return LINK_STATES[tunnel.state] || null;
  const mine = (panes || []).filter((p) => p && p.host === hostId && p.state !== 'exited');
  if (mine.some((p) => p.state !== 'reconnecting')) return 'UP';
  return mine.length ? 'DOWN' : null;
}

// MAC state for the top bar: the reverse tunnel when the hub runs one, else the [MAC] panes.
export function macState(panes, tunnel) {
  return linkState(panes, 'mac', tunnel);
}

// Every remote host's link, in hello order, then hosts the page does not know that panes name:
// [{ id, label, color, state: 'UP' | 'CONNECTING' | 'DOWN' | null }]. The reverse tunnel belongs
// to the mac host (the only host that may have one).
export function remoteStates(panes, catalog, tunnel) {
  const c = catalogOf(catalog);
  const ids = [...c.values()].filter((h) => h.kind === 'remote').map((h) => h.id);
  for (const p of panes || []) {
    if (p && typeof p.host === 'string' && p.host !== 'pc' && !ids.includes(p.host) && p.state !== 'exited') ids.push(p.host);
  }
  return ids.map((id) => {
    const h = hostInfo(id, c);
    return { id: h.id, label: h.label, color: h.color, state: linkState(panes, id, id === 'mac' ? tunnel : null) };
  });
}

const linkCls = (s) => (s === 'UP' ? 'ok' : s === 'CONNECTING' ? 'warn' : s ? 'bad' : 'off');

// Top bar segments for the remote links. Up to two hosts: one segment each ("MAC: UP",
// "VPS: DOWN"). Three or more: one calm summary ("REMOTE: 1/2 UP", over the hosts that have panes
// or a tunnel; "REMOTE: -" when none has), with every host in its tooltip, so the bar never overflows.
export function linkSegments(remotes, max = 2) {
  const list = Array.isArray(remotes) ? remotes : [];
  const line = (r) => `${r.label}: ${r.state || '-'}`;
  if (list.length <= max) {
    return list.map((r) => ({
      key: `host-${r.id}`, text: line(r), cls: linkCls(r.state),
      title: r.id === 'mac' && r.label === 'MAC' ? 'link to the Mac' : `link to [${r.label}]`,
    }));
  }
  const live = list.filter((r) => r.state);
  const up = live.filter((r) => r.state === 'UP').length;
  const down = live.filter((r) => r.state === 'DOWN').length;
  const cls = !live.length ? 'off' : up === live.length ? 'ok' : down === live.length ? 'bad' : 'warn';
  return [{
    key: 'remote', text: live.length ? `REMOTE: ${up}/${live.length} UP` : 'REMOTE: -', cls,
    title: `links to ${list.length} remote hosts: ${list.map(line).join(', ')}`,
  }];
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
export function signalWhere(e, catalog) {
  if (!e) return '';
  if (e.source === 'bola') return 'BOLA diff';
  if (e.pane === null || e.pane === undefined) return e.source || '-';
  return `pane ${e.pane} [${hostTag(e.host, catalog)}]`;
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
// remotes (stage 12): remoteStates() for linkSegments; without it, the one `mac` state as before.
export function barSegments({ target, status, mac, remotes }) {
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
  if (Array.isArray(remotes)) {
    out.push(...linkSegments(remotes));
  } else {
    const m = mac || null;
    out.push({ key: 'mac', text: `MAC: ${m || '-'}`, cls: linkCls(m), title: 'link to the Mac' });
  }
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

// Ctrl+Shift+V (stage 13): where a clipboard paste aimed at `pane` goes. 'hub' when it reaches a
// remote pane - the pane itself, or any pane of its synchronized window - on any host but the local
// pc (a pane whose host is unknown counts as remote): the hub's send-to-pane checks the text for
// secrets and asks first. 'local' otherwise: the terminal pastes it as typed input, as before.
export function clipboardRoute(layout, pane, hostOf) {
  const reach = syncTargets(layout, pane);
  return reach.some((id) => hostOf(id) !== 'pc') ? 'hub' : 'local';
}

// display-panes (stage 13): the pane at index i (from 0, layout order) of a window, or null.
export function paneAtIndex(win, i) {
  if (!win || !Number.isInteger(i) || i < 0) return null;
  const ids = leaves(win.root);
  return i < ids.length ? ids[i] : null;
}

// find-window (stage 13): the layout after Enter on a match - its pane selected (its window becomes
// current), or its window when the pane has gone; null when both have gone.
export function findJump(layout, match) {
  if (!match) return null;
  if (windowOfPane(layout, match.pane)) return selectPane(layout, match.pane);
  if (layout.windows.some((w) => w.id === match.window)) return selectWindow(layout, match.window);
  return null;
}

// choose-buffer (stage 11): the selection after the list changed, kept on the same name when it
// is still there, else on the same place.
export function keepBufferSel(list, name, index = 0) {
  if (!list.length) return { name: null, index: 0 };
  const i = list.findIndex((b) => b.name === name);
  const at = i >= 0 ? i : Math.max(0, Math.min(index, list.length - 1));
  return { name: list[at].name, index: at };
}

// clear-history (stage 14): drops an xterm.js terminal's scrollback - every line above the visible
// screen, in the normal and the alternate buffer - and keeps the visible screen, like tmux. The hub
// (src/screen.js) and the page run the same steps, so both keep the same lines. Public xterm.js API
// only, and no bytes go into the stream (an injected escape sequence could land inside one that a
// pane's output split across two chunks): a scrollback limit of 0 trims both buffers, then the old
// limit comes back for new lines. scrollToTop first gives the page's scrollbar a scroll event, so it
// syncs to the shorter buffer. Call it from a write('') callback to run in stream order.
export function dropScrollback(term) {
  const keep = term.options.scrollback;
  if (typeof term.scrollToTop === 'function') term.scrollToTop();
  term.options.scrollback = 0;
  term.options.scrollback = keep;
  if (typeof term.scrollToBottom === 'function') term.scrollToBottom();
}

// ---------------------------------------------------------------- stage 14.3: terminal ergonomics

// Theme presets. The hub's `theme` option is one of these names, never free CSS: the page sets
// <html data-theme="..."> (theme.css has the matching custom properties) and gives every xterm the
// palette below. warm-dark is the original look. minimumContrastRatio lets xterm.js lift program
// colours that would be hard to read on the background (1 = off).
export const THEME_NAMES = Object.freeze(['warm-dark', 'slate-dark', 'high-contrast', 'paper-light']);
export const DEFAULT_THEME = 'warm-dark';
export const XTERM_COLOR_KEYS = Object.freeze(['background', 'foreground', 'cursor', 'cursorAccent', 'selectionBackground',
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite']);
export const SEARCH_DECOR_KEYS = Object.freeze(['matchBackground', 'matchBorder', 'matchOverviewRuler',
  'activeMatchBackground', 'activeMatchBorder', 'activeMatchColorOverviewRuler']);

const preset = (label, minimumContrastRatio, xterm, search) => Object.freeze({
  label, minimumContrastRatio, xterm: Object.freeze(xterm), search: Object.freeze(search),
});

export const THEMES = Object.freeze({
  'warm-dark': preset('warm dark (amber)', 1, {
    background: '#15110e', foreground: '#e9dfd1', cursor: '#f2a65a', cursorAccent: '#15110e', selectionBackground: '#f2a65a55',
    black: '#1d1814', red: '#e5674f', green: '#9fc46a', yellow: '#f2c14e',
    blue: '#6fa8dc', magenta: '#c58ad8', cyan: '#5fc1b6', white: '#d9cbb8',
    brightBlack: '#6b5d52', brightRed: '#ff8a70', brightGreen: '#b8dc85', brightYellow: '#ffd77a',
    brightBlue: '#92c1ec', brightMagenta: '#dba8ea', brightCyan: '#86dcd2', brightWhite: '#fff5e8',
  }, {
    matchBackground: '#5a3d1f', matchBorder: '#8a5a2a', matchOverviewRuler: '#f2a65a',
    activeMatchBackground: '#f2a65a', activeMatchBorder: '#ffd77a', activeMatchColorOverviewRuler: '#ffd77a',
  }),
  'slate-dark': preset('slate dark (blue)', 1, {
    background: '#11151b', foreground: '#d8dee9', cursor: '#7cb7ff', cursorAccent: '#11151b', selectionBackground: '#7cb7ff44',
    black: '#1c222b', red: '#e06c75', green: '#98c379', yellow: '#e5c07b',
    blue: '#61afef', magenta: '#c678dd', cyan: '#56b6c2', white: '#c8ced8',
    brightBlack: '#6b7685', brightRed: '#ff7b86', brightGreen: '#b5e08f', brightYellow: '#f0d197',
    brightBlue: '#8cc8ff', brightMagenta: '#d99cf0', brightCyan: '#7fd1db', brightWhite: '#f5f7fa',
  }, {
    matchBackground: '#24364d', matchBorder: '#3d5a80', matchOverviewRuler: '#7cb7ff',
    activeMatchBackground: '#7cb7ff', activeMatchBorder: '#b9d9ff', activeMatchColorOverviewRuler: '#b9d9ff',
  }),
  'high-contrast': preset('high contrast (black)', 7, {
    background: '#000000', foreground: '#ffffff', cursor: '#ffd700', cursorAccent: '#000000', selectionBackground: '#3a6fff99',
    black: '#262626', red: '#ff5f5f', green: '#5fff5f', yellow: '#ffff5f',
    blue: '#5fafff', magenta: '#ff5fff', cyan: '#5fffff', white: '#e5e5e5',
    brightBlack: '#a8a8a8', brightRed: '#ff8787', brightGreen: '#87ff87', brightYellow: '#ffff87',
    brightBlue: '#87cfff', brightMagenta: '#ff87ff', brightCyan: '#87ffff', brightWhite: '#ffffff',
  }, {
    matchBackground: '#5c4a00', matchBorder: '#ffd700', matchOverviewRuler: '#ffd700',
    activeMatchBackground: '#ffd700', activeMatchBorder: '#ffffff', activeMatchColorOverviewRuler: '#ffffff',
  }),
  'paper-light': preset('paper light', 4.5, {
    background: '#fbf8f3', foreground: '#24211d', cursor: '#a8520f', cursorAccent: '#fbf8f3', selectionBackground: '#a8520f33',
    black: '#24292f', red: '#c0262d', green: '#116329', yellow: '#7a5200',
    blue: '#0b5cb5', magenta: '#7a3db0', cyan: '#136f75', white: '#6e7781',
    brightBlack: '#57606a', brightRed: '#a40e26', brightGreen: '#1a7f37', brightYellow: '#633c01',
    brightBlue: '#1f6fd0', brightMagenta: '#8a4fd0', brightCyan: '#2a7f95', brightWhite: '#8c959f',
  }, {
    matchBackground: '#f5d9b8', matchBorder: '#c98a4a', matchOverviewRuler: '#a8520f',
    activeMatchBackground: '#f0b070', activeMatchBorder: '#a8520f', activeMatchColorOverviewRuler: '#a8520f',
  }),
});

// A theme option value -> a preset name (anything else is the default).
export const themeName = (v) => (typeof v === 'string' && THEME_NAMES.includes(v) ? v : DEFAULT_THEME);

// Font size: the hub's `font-size` option is the default; a browser may keep its own in
// localStorage (FONT_SIZE_KEY), changed with Ctrl+= / Ctrl+- / Ctrl+0.
export const FONT_SIZE_MIN = 10;
export const FONT_SIZE_MAX = 24;
export const FONT_SIZE_DEFAULT = 14;
export const FONT_SIZE_KEY = 'qmux.fontSize';

// A whole number from 10 to 24 (a number, or a string of digits as localStorage keeps it) -> that
// number; anything else -> null.
export function validFontSize(v) {
  if (typeof v === 'string') return /^\d{1,2}$/.test(v) ? validFontSize(Number(v)) : null;
  return Number.isInteger(v) && v >= FONT_SIZE_MIN && v <= FONT_SIZE_MAX ? v : null;
}

// Any number -> the nearest size from 10 to 24; not a number -> the default.
export function clampFontSize(v) {
  const n = Number(v);
  if (typeof v === 'boolean' || v === null || v === '' || !Number.isFinite(n)) return FONT_SIZE_DEFAULT;
  return Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, Math.round(n)));
}

// The size a page uses: its own stored size when valid, else the hub's option, else 14.
export function effectiveFontSize(stored, hubOption) {
  return validFontSize(stored) ?? validFontSize(hubOption) ?? FONT_SIZE_DEFAULT;
}

// One Ctrl+= / Ctrl+- / Ctrl+0 step. action: 'bigger' | 'smaller' | 'reset'.
// -> { size, store }: store is the number to keep in localStorage, or null to remove the key.
export function fontSizeStep(current, action, hubOption) {
  const hub = validFontSize(hubOption) ?? FONT_SIZE_DEFAULT;
  if (action === 'reset') return { size: hub, store: null };
  const cur = clampFontSize(current);
  const size = action === 'bigger' ? Math.min(FONT_SIZE_MAX, cur + 1) : action === 'smaller' ? Math.max(FONT_SIZE_MIN, cur - 1) : cur;
  return { size, store: size };
}

// Safe links. Only Ctrl+Click (Cmd+Click on macOS) opens one, and only an http / https URL that
// safeLinkUrl accepts. A plain click stays a terminal click.
export const LINK_MAX = 2048;
export const linkClick = (ev, isMac) => Boolean(ev) && !ev.altKey && (isMac ? ev.metaKey === true : ev.ctrlKey === true);

const TRIM_TAIL = new Set(['.', ',', ';', ':', '!', '?', '"', "'", '>']);
const CLOSE_OPEN = new Map([[')', '('], [']', '['], ['}', '{']]);

// The end of s[start, end) once trailing punctuation is trimmed. A closing bracket stays only when
// the URL has a matching opening one (https://en.wikipedia.org/wiki/Tmux_(software) keeps its ')').
function trimLinkEnd(s, start, end) {
  const count = new Map([['(', 0], [')', 0], ['[', 0], [']', 0], ['{', 0], ['}', 0]]);
  for (let i = start; i < end; i++) if (count.has(s[i])) count.set(s[i], count.get(s[i]) + 1);
  while (end > start) {
    const c = s[end - 1];
    if (TRIM_TAIL.has(c)) { end--; continue; }
    if (CLOSE_OPEN.has(c) && count.get(c) > count.get(CLOSE_OPEN.get(c))) { count.set(c, count.get(c) - 1); end--; continue; }
    break;
  }
  return end;
}

// Whitespace, control characters (C0, DEL, C1), invisible and bidi-control characters, and the
// backslash (URL parsers read it as '/') never appear in a link qmux opens. Checked by code point.
function badLinkChar(c) {
  return c <= 0x20 || (c >= 0x7f && c <= 0xa0) || c === 0xad || c === 0x61c || c === 0x1680 || c === 0x180e
    || (c >= 0x2000 && c <= 0x200f) || (c >= 0x2028 && c <= 0x202f) || (c >= 0x205f && c <= 0x206f)
    || c === 0x3000 || c === 0xfeff || (c >= 0xfff9 && c <= 0xfffb) || c === 0x5c;
}
function hasBadLinkChar(s) {
  for (let i = 0; i < s.length; i++) if (badLinkChar(s.charCodeAt(i))) return true;
  return false;
}

const effectivePort = (u) => u.port || (u.protocol === 'https:' ? '443' : '80');

// qmux's own token URL: a `t` query parameter on the hub's origin, or on any host at the hub's port
// (the token URL names 127.0.0.1, a LAN or tailnet address; the page may be on another name).
function hubTokenUrl(u, hubOrigin) {
  if (!u.searchParams.has('t') || !hubOrigin) return false;
  let hub;
  try { hub = new URL(String(hubOrigin)); } catch { return false; }
  return u.origin === hub.origin || effectivePort(u) === effectivePort(hub);
}

// A link found in a pane (or an OSC 8 hyperlink target) -> the normalized URL to open, or null.
// http: and https: only, at most 2048 characters, trailing punctuation trimmed (balanced), no
// credentials (user@ / user:pass@), no whitespace or control characters, never qmux's token URL.
export function safeLinkUrl(raw, { hubOrigin } = {}) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > LINK_MAX) return null;
  if (hasBadLinkChar(raw)) return null;
  const s = raw.slice(0, trimLinkEnd(raw, 0, raw.length));
  const scheme = /^https?:\/\//i.exec(s);
  if (!scheme) return null;
  const rest = s.slice(scheme[0].length);
  let a = rest.length;
  for (const ch of ['/', '?', '#']) { const k = rest.indexOf(ch); if (k >= 0 && k < a) a = k; }
  const authority = rest.slice(0, a);
  if (!authority || authority.includes('@')) return null;
  let u;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password || !u.hostname) return null;
  if (u.href.length > LINK_MAX || hasBadLinkChar(u.href)) return null;
  if (hubTokenUrl(u, hubOrigin)) return null;
  return u.href;
}

// Characters that end a link in pane text: whitespace and control characters, anything past ASCII,
// and " < > ` \ (quotes and brackets inside a URL stay; trimLinkEnd drops them at the end).
const linkStop = (c) => c <= 0x20 || c >= 0x7f || c === 0x22 || c === 0x3c || c === 0x3e || c === 0x60 || c === 0x5c;
const wordChar = (c) => (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x5f;

// 'http://' -> 7, 'https://' -> 8 at s[i] (any case), else 0.
function schemeAt(s, i) {
  if (s.slice(i, i + 4).toLowerCase() !== 'http') return 0;
  let j = i + 4;
  if (s[j] === 's' || s[j] === 'S') j++;
  return s.slice(j, j + 3) === '://' ? j + 3 - i : 0;
}

export const LINKS_PER_LINE = 256;

// http(s) links in one line of pane text -> [{ start, end, url }] (end exclusive, string indexes).
// One pass, no backtracking regex: each character is looked at a fixed number of times.
export function findLineLinks(text) {
  const s = String(text);
  const n = s.length;
  const out = [];
  let i = 0;
  while (i < n && out.length < LINKS_PER_LINE) {
    const c = s.charCodeAt(i);
    const len = (c === 0x68 || c === 0x48) && (i === 0 || !wordChar(s.charCodeAt(i - 1))) ? schemeAt(s, i) : 0;
    if (!len) { i++; continue; }
    let j = i + len;
    while (j < n && !linkStop(s.charCodeAt(j))) j++;
    const end = trimLinkEnd(s, i, j);
    if (end > i + len) out.push({ start: i, end, url: s.slice(i, end) });
    i = Math.max(j, i + 1);
  }
  return out;
}

// One xterm.js buffer line -> { text, cols }: the line's characters, and for each string index the
// cell column it sits in (a wide character takes two cells, so they differ). Duck-typed on the
// public IBufferLine API (length, getCell(x).getChars() / getWidth()).
export function bufferLineText(line) {
  let text = '';
  const cols = [];
  for (let x = 0; x < line.length; x++) {
    const cell = line.getCell(x);
    if (!cell) break;
    if (cell.getWidth() === 0) continue; // the second half of a wide character
    const ch = cell.getChars() || ' ';
    for (let k = 0; k < ch.length; k++) { text += ch[k]; cols.push(x); }
  }
  return { text, cols };
}

// How far a logical line is followed from the hovered row, each way, in cells: a link is at most
// LINK_MAX characters, so this covers any link that could open and keeps every hover linear.
export const WRAP_SCAN_MAX = LINK_MAX + 64;

// The logical line around buffer row `row` (0-based): the rows before it that it continues and the
// wrapped rows after it (xterm marks a row that continues the one above with isWrapped).
// getLine(i) -> an xterm IBufferLine or undefined. -> { text, cells: [{ x, row }] per string index,
// cutStart, cutEnd } (cut*: the walk stopped at WRAP_SCAN_MAX while the line went on).
export function joinWrappedLines(getLine, row, cap = WRAP_SCAN_MAX) {
  const here = getLine(row);
  if (!here) return { text: '', cells: [], cutStart: false, cutEnd: false };
  let first = row;
  let cutStart = false;
  for (let chars = 0; first > 0;) {
    const cur = getLine(first);
    const prev = getLine(first - 1);
    if (!cur || !cur.isWrapped || !prev) break;
    if (chars >= cap) { cutStart = true; break; }
    chars += prev.length;
    first--;
  }
  let last = row;
  let cutEnd = false;
  for (let chars = 0; ;) {
    const next = getLine(last + 1);
    if (!next || !next.isWrapped) break;
    if (chars >= cap) { cutEnd = true; break; }
    chars += next.length;
    last++;
  }
  let text = '';
  const cells = [];
  for (let r = first; r <= last; r++) {
    const part = bufferLineText(getLine(r));
    text += part.text;
    for (const x of part.cols) cells.push({ x, row: r });
  }
  return { text, cells, cutStart, cutEnd };
}

// The safe links that touch buffer row `row`, found on its whole logical line, so a URL that wraps
// onto the next rows is one link (and a wrapped token URL is refused as a whole). A link cut by the
// scan limit is dropped, never shortened. -> [{ raw, url, start: { x, y }, end: { x, y } }] with
// xterm's 1-based, end-inclusive cell coordinates.
export function wrappedLineLinks(getLine, row, { hubOrigin } = {}) {
  const { text, cells, cutStart, cutEnd } = joinWrappedLines(getLine, row);
  const out = [];
  for (const m of findLineLinks(text)) {
    if ((cutStart && m.start === 0) || (cutEnd && m.end === text.length)) continue;
    const a = cells[m.start];
    const b = cells[m.end - 1];
    if (a.row > row || b.row < row) continue; // not on the hovered row
    const url = safeLinkUrl(m.url, { hubOrigin });
    if (!url) continue;
    out.push({ raw: m.url, url, start: { x: a.x + 1, y: a.row + 1 }, end: { x: b.x + 1, y: b.row + 1 } });
  }
  return out;
}
