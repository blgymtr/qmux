// qmux browser client: target bar, sidebar, split stage, drawer, tmux keys.
// The hub owns every pane and the shared window layout; this page renders them, sends keystrokes,
// asks for sizes and proposes layout changes. Authentication rides on the HttpOnly cookie set by the hub.
import * as L from './layout.js';
import { PrefixHandler, KEY_HELP, DIRECT_HELP, COPY_KEY_HELP, COPY_HELP, TREE_HELP, BUFFER_HELP, FIND_HELP, copyModeKey, treeKey, bufferKey, findKey, displayPanesKey,
  isCaptureKey, popupCommand, fontSizeKey, DISPLAY_PANES_MS, DISPLAY_PANES_MIN, DISPLAY_PANES_MAX } from './keys.js';
import * as T from './tree.js';
import * as CM from './copymode.js';
import { drawerTabs, windowLabel, statusWindows, stageRects, splitSize, adoptOrphans, resizeRequest, hostTag, barSegments, remoteStates, showTargetBar,
  sortSignals, mergeSignals, unreadCount, maxSignal, signalClass, signalWhere, shortlistLine, previewUrl, PREVIEW_HOSTS, keepInHistory, keepBufferSel, syncBadge, popupRect,
  alertMarks, alertTitle, hostCatalog, hostColorClass, hostBadgeClass, profileGroups, clipboardRoute, paneAtIndex, findJump,
  dropScrollback, THEMES, themeName, FONT_SIZE_KEY, validFontSize, effectiveFontSize, fontSizeStep, safeLinkUrl, findLineLinks,
  bufferLineText, linkClick } from './ui.js';

const { Terminal, FitAddon, Unicode11Addon, SearchAddon } = window;
const $ = (id) => document.getElementById(id);

// Stage 14.3: colours come from the hub's `theme` option (one of the ui.js THEMES presets).
const currentTheme = () => THEMES[themeName(state.options.theme)];
const IS_MAC = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent || '');
const LINK_KEY = IS_MAC ? 'Cmd' : 'Ctrl';
const ICONS = {
  zoom: '<svg viewBox="0 0 16 16"><path d="M2 6V2h4M14 6V2h-4M2 10v4h4M14 10v4h-4"/></svg>',
  row: '<svg viewBox="0 0 16 16"><rect x="2" y="2.5" width="12" height="11" rx="1.5"/><path d="M8 2.5v11"/></svg>',
  col: '<svg viewBox="0 0 16 16"><rect x="2" y="2.5" width="12" height="11" rx="1.5"/><path d="M2 8h12"/></svg>',
  close: '<svg viewBox="0 0 16 16"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>',
  send: '<svg viewBox="0 0 16 16"><path d="M2.5 8h9M8.5 4.5L12 8l-3.5 3.5M13.5 3v10"/></svg>',
};

const state = {
  ws: null, retry: 0, detached: false, version: '', windowsPty: null,
  panes: new Map(),            // id -> pane view
  layout: L.emptyLayout(),     // shared with every client through the hub
  catalog: { profiles: [], workspaces: [], defaults: {} },
  hosts: hostCatalog(undefined), // stage 12: hello.hosts as id -> { id, label, color, kind }, pc first
  req: 0, pending: new Map(),  // spawn req -> what to do with the new pane
  sizeReq: new Map(),          // pane id -> size asked for and not yet confirmed
  prefix: new PrefixHandler('C-b'),
  copy: null,                  // pane id in copy mode
  cm: null,                    // its vi copy-mode model (copymode.js), see enterCopy
  searching: null,             // pane id whose search bar is open
  ask: null,                   // { text, yes } waiting for y / n
  drag: null,                  // gutter drag in progress
  queued: null,                // layout from the hub that arrived during a drag
  drawerOpen: localStorage.getItem('qmux.drawer') !== '0',
  drawerTab: {},
  focused: null,
  msgTimer: null,
  target: null,      // active target (stage 6): { name, hasScope, hasRules, scope, rules }
  targets: [],       // [{ name, hasScope, hasRules }]
  status: null,      // probes: burp, burpMcp, cyberBase, localAi
  tunnel: null,
  scopeLib: null,    // 'cyber-base' | 'built-in'
  scopeInput: '',
  scopeResult: null,
  burp: [],          // quiet feed entries (stage 7), newest last, capped
  burpDown: false,   // Burp MCP not answering
  burpDropped: null, // { outOfScope, static, duplicate } totals since the feed reset
  burpSel: null,     // selected entry signature
  burpWatching: false,
  bola: null,        // last BOLA diff result or error
  signals: [],       // signals board (stage 8), most severe first
  signalsRead: 0,    // highest entry number seen in the Signals tab
  signalLib: null,   // 'cyber-base' | 'built-in'
  shortlist: null,   // last shortlist hand-off result, or { pending: true }
  preview: loadPreview(), // Preview tab (stage 9): { host, port, path }
  previewView: null,      // its DOM, kept so the iframe does not reload on every render
  diff: { workspace: null, status: null, sel: null, text: null }, // Git Diff tab (stage 9)
  sendLast: null,         // last send-to-pane target
  sendPending: null,      // the send-to-pane / buffer-paste message until the hub answers (a [MAC] secret asks first)
  options: { 'base-index': 0, mouse: 'on', 'history-limit': 5000 }, // set-option values from the hub (stage 10)
  commands: [],           // command names for Tab completion in the Ctrl+B : prompt
  cmdReq: new Map(),      // req -> the command line, until its cmd-result
  promptOpen: false,
  tree: null,             // choose-tree overlay (stage 11), see openTree
  buffers: [],            // paste buffers on the hub (stage 11): [{ name, size, lines, preview }], masked, newest first
  chooser: null,          // choose-buffer sheet (Ctrl+B #), see openBuffers
  popup: null,            // display-popup (stage 11): { pane, w, h, closeOnExit } from the hub, shown on every page
  pipes: new Map(),       // pipe-pane (stage 11): pane id -> file name in the hub's pipes folder
  alerts: new Map(),      // window alerts from the hub (stage 11): window id -> { activity, silence }
  numbers: null,          // display-panes (stage 13): { win, timer } while the pane numbers show
  finder: null,           // find-window sheet (stage 13): { matches, index, view }
  clipReq: null,          // the req of a Ctrl+Shift+V paste sent through the hub (stage 13)
};

const TREE_POLL_MS = 800;     // preview refresh while the selection stays
const TREE_DEBOUNCE_MS = 120; // after the selection moves

const HIST_KEY = 'qmux.cmdhist';
const HIST_MAX = 100;
const COMPLETE_ARGS = {
  'select-layout': L.LAYOUTS, selectl: L.LAYOUTS,
  'set-option': ['prefix', 'history-limit', 'mouse', 'base-index', 'escape-time', 'display-panes-time', 'font-size', 'theme'],
  set: ['prefix', 'history-limit', 'mouse', 'base-index', 'escape-time', 'display-panes-time', 'font-size', 'theme'],
  'set-window-option': ['synchronize-panes', 'monitor-activity', 'monitor-silence'], setw: ['synchronize-panes', 'monitor-activity', 'monitor-silence'],
};
const baseIndex = () => Number(state.options['base-index']) || 0;

function loadPreview() {
  // qmux's cookie belongs to the host name it is served on; the other loopback name never gets it.
  const other = location.hostname === 'localhost' ? '127.0.0.1' : 'localhost';
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('qmux.preview') || '{}') || {}; } catch {}
  return {
    host: saved.host === '127.0.0.1' || saved.host === 'localhost' ? saved.host : other,
    port: typeof saved.port === 'string' ? saved.port.slice(0, 5) : '',
    path: typeof saved.path === 'string' ? saved.path.slice(0, 512) : '/',
  };
}

const SEND_MAX = 16384; // send-to-pane's limit on the hub (src/sendpane.js)
const BURP_MAX = 500;
const SIGNALS_MAX = 300;

function send(obj) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(obj));
}

const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
const titleOf = (id) => { const p = state.panes.get(id); return p ? p.info.title : ''; };
const currentWin = () => L.currentWindow(state.layout);
const hostOfPane = (id) => { const p = state.panes.get(id); return p ? (p.info.host || 'pc') : undefined; };
// Host labels and badges (stage 12) come from hello.hosts; colours are fixed classes (theme.css).
const tagOf = (host) => hostTag(host, state.hosts);
const hostBadge = (host) => el('span', hostBadgeClass(host, state.hosts), tagOf(host));
const hostName = (host) => (host === 'mac' && tagOf(host) === 'MAC' ? 'the Mac' : `[${tagOf(host)}]`);
const syncOf = (win) => syncBadge(win, hostOfPane, state.hosts);
// A state dot; a reconnecting remote pane's ring takes its host's colour.
const dotClass = (info) => `dot ${info.state}${info.state === 'reconnecting' ? ` ${hostColorClass(info.host, state.hosts)}` : ''}`;
const activePane = () => { const w = currentWin(); return w ? state.panes.get(w.active) : null; };

// ---------------------------------------------------------------- terminals

// Terminal queries are answered once, by the hub. The browser copy stays silent,
// otherwise every attached client would send its own answer as keystrokes.
function muteQueries(term) {
  const p = term.parser;
  const handled = () => true;
  p.registerCsiHandler({ final: 'c' }, handled);                         // DA1
  p.registerCsiHandler({ prefix: '>', final: 'c' }, handled);            // DA2
  p.registerCsiHandler({ final: 'n' }, handled);                         // DSR / CPR
  p.registerCsiHandler({ prefix: '?', final: 'n' }, handled);
  p.registerCsiHandler({ intermediates: '$', final: 'p' }, handled);     // DECRQM
  p.registerCsiHandler({ prefix: '?', intermediates: '$', final: 'p' }, handled);
  p.registerCsiHandler({ prefix: '>', final: 'q' }, handled);            // XTVERSION
  p.registerDcsHandler({ intermediates: '$', final: 'q' }, handled);     // DECRQSS
  for (const n of [4, 10, 11, 12]) p.registerOscHandler(n, (data) => data.includes('?')); // colour queries
}

// ---------------------------------------------------------------- stage 14.3: theme, font size, links

// The `theme` option: <html data-theme> for theme.css, and every open xterm (popups too) at once.
function applyTheme() {
  const name = themeName(state.options.theme);
  if (document.documentElement.dataset.theme !== name) document.documentElement.dataset.theme = name;
  const t = THEMES[name];
  for (const pane of state.panes.values()) {
    if (pane.themeName === name) continue;
    pane.term.options.theme = { ...t.xterm };
    pane.term.options.minimumContrastRatio = t.minimumContrastRatio;
    pane.themeName = name;
  }
}

// Font size: this browser's own size (localStorage qmux.fontSize, 10 to 24) when set, else the
// hub's `font-size` option. An invalid stored value is removed.
function storedFontSize() {
  let raw = null;
  try { raw = localStorage.getItem(FONT_SIZE_KEY); } catch { return null; }
  if (raw === null) return null;
  const v = validFontSize(raw);
  if (v === null) { try { localStorage.removeItem(FONT_SIZE_KEY); } catch { /* private mode */ } }
  return v;
}
const currentFontSize = () => effectiveFontSize(storedFontSize(), state.options['font-size']);

// Every pane takes the size; the visible ones are fitted and their new cell counts go to the hub
// like any other resize (the rest fit when they are shown).
function applyFontSize() {
  const size = currentFontSize();
  let changed = false;
  for (const pane of state.panes.values()) {
    if (pane.term.options.fontSize === size) continue;
    pane.term.options.fontSize = size;
    changed = true;
  }
  if (changed) scheduleFit();
  return size;
}

// Ctrl+= / Ctrl+- / Ctrl+0 in a terminal.
function fontSizeAction(action) {
  const step = fontSizeStep(currentFontSize(), action, state.options['font-size']);
  try {
    if (step.store === null) localStorage.removeItem(FONT_SIZE_KEY);
    else localStorage.setItem(FONT_SIZE_KEY, String(step.store));
  } catch { /* private mode: this page only */ }
  const size = applyFontSize();
  flash(step.store === null ? `font size ${size} (the hub's font-size)` : `font size ${size} (this browser; Ctrl+0 resets)`);
}

// Links. The hint follows the mouse over a link; only Ctrl+Click (Cmd+Click on macOS) opens it,
// in a new tab without opener or referrer. A plain click stays a terminal click / selection.
function linkHint(ev, url, refused = false) {
  let hint = $('link-hint');
  if (!hint) {
    hint = el('div');
    hint.id = 'link-hint';
    document.body.append(hint);
  }
  hint.className = refused ? 'refused' : '';
  if (refused) hint.textContent = 'link not opened: only plain http / https links (no credentials, no qmux token)';
  else hint.replaceChildren(el('span', 'key', `${LINK_KEY}+Click`), ` to open ${url.length > 160 ? `${url.slice(0, 160)}...` : url}`);
  hint.hidden = false;
  const x = Math.min(ev.clientX + 12, window.innerWidth - 40);
  const y = ev.clientY + 18 > window.innerHeight - 24 ? ev.clientY - 28 : ev.clientY + 18;
  hint.style.left = `${Math.max(4, x)}px`;
  hint.style.top = `${Math.max(4, y)}px`;
}
function hideLinkHint() { const h = $('link-hint'); if (h) h.hidden = true; }

function openLink(ev, raw) {
  if (!linkClick(ev, IS_MAC)) return;
  const url = safeLinkUrl(raw, { hubOrigin: location.origin });
  if (!url) { flash('link not opened: only plain http / https links (no credentials, no qmux token)'); return; }
  if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
  hideLinkHint();
  window.open(url, '_blank', 'noopener,noreferrer');
}

// OSC 8 hyperlinks (xterm's linkHandler option): the target goes through safeLinkUrl too, and the
// hint shows the real target, not the text the program printed over it.
const OSC_LINKS = {
  allowNonHttpProtocols: false,
  activate: (ev, uri) => openLink(ev, uri),
  hover: (ev, uri) => { const url = safeLinkUrl(uri, { hubOrigin: location.origin }); linkHint(ev, url || '', !url); },
  leave: () => hideLinkHint(),
};

// http(s) links in the pane text (findLineLinks on one buffer line); refused ones are not links.
function textLinks(term) {
  return {
    provideLinks(y, done) {
      const line = term.buffer.active.getLine(y - 1);
      if (!line) { done(undefined); return; }
      const { text, cols } = bufferLineText(line);
      const links = [];
      for (const m of findLineLinks(text)) {
        const url = safeLinkUrl(m.url, { hubOrigin: location.origin });
        if (!url) continue;
        links.push({
          text: m.url,
          range: { start: { x: cols[m.start] + 1, y }, end: { x: cols[m.end - 1] + 1, y } },
          decorations: { pointerCursor: false, underline: true },
          activate: (ev) => openLink(ev, m.url),
          hover: (ev) => linkHint(ev, url),
          leave: () => hideLinkHint(),
        });
      }
      done(links.length ? links : undefined);
    },
  };
}

function toolButton(icon, title, onClick, extra = '') {
  const b = el('button', extra);
  b.type = 'button';
  b.title = title;
  b.innerHTML = ICONS[icon];
  b.addEventListener('click', (ev) => { ev.stopPropagation(); onClick(); });
  return b;
}

function ensurePane(info) {
  let pane = state.panes.get(info.id);
  if (pane) { pane.info = info; updateHead(pane); return pane; }
  const id = info.id;
  const slot = el('div', 'slot off');
  const card = el('div', 'card');
  const head = el('div', 'card-head');
  const host = hostBadge(info.host);
  const dot = el('span', 'dot');
  const title = el('span', 'title');
  const pin = el('span', 'pin-tag', 'pin'); // stage 14: shown while select-pane -T pins the title
  pin.hidden = true;
  const size = el('span', 'size');
  const pipe = el('span', 'pipe-tag', 'PIPE'); // pipe-pane (stage 11): shown while the hub pipes this pane
  pipe.hidden = true;
  const tools = el('span', 'tools');
  if (info.popup) {
    // A popup pane (stage 11) never goes into a window: no zoom or split, and the close button
    // closes it at once (like prefix Esc).
    tools.append(
      toolButton('send', 'Send the selection or some text to another pane (no Enter unless Execute)', () => openSendSheet(id)),
      toolButton('close', 'Close the popup (prefix Esc)', () => send({ t: 'close', pane: id }), 'danger'),
    );
    head.append(el('span', 'popup-tag', 'POPUP'));
  } else {
    tools.append(
      toolButton('send', 'Send the selection or some text to another pane (no Enter unless Execute)', () => openSendSheet(id)),
      toolButton('zoom', 'Zoom in / out (prefix z)', () => command({ cmd: 'zoom', pane: id })),
      toolButton('row', 'Split left / right (prefix %)', () => splitFrom(id, 'row')),
      toolButton('col', 'Split top / bottom (prefix ")', () => splitFrom(id, 'col')),
      toolButton('close', 'Close the pane (prefix x)', () => askClose(id), 'danger'),
    );
  }
  head.append(host, dot, pin, title, pipe, size, tools);
  const body = el('div', 'card-body');
  const termHost = el('div', 'term-host');
  body.append(termHost);
  card.append(head, body);
  slot.append(card);
  $('cards').append(slot);

  const theme = currentTheme();
  const term = new Terminal({
    cols: info.cols, rows: info.rows, scrollback: Number(state.options['history-limit']) || 5000, allowProposedApi: true,
    theme: { ...theme.xterm }, minimumContrastRatio: theme.minimumContrastRatio,
    fontFamily: '"Cascadia Mono", Consolas, Menlo, "SF Mono", monospace', fontSize: currentFontSize(), cursorBlink: true,
    linkHandler: OSC_LINKS, // OSC 8 hyperlinks: safeLinkUrl + Ctrl+Click, like the links found in the text
    ...(state.windowsPty ? { windowsPty: state.windowsPty } : {}), // same resize rules as the hub's screen
  });
  const fit = new FitAddon.FitAddon();
  const search = new SearchAddon.SearchAddon();
  term.loadAddon(fit);
  term.loadAddon(search);
  term.loadAddon(new Unicode11Addon.Unicode11Addon());
  term.unicode.activeVersion = '11';
  muteQueries(term);
  term.open(termHost);
  term.registerLinkProvider(textLinks(term));
  term.onData((data) => { if (state.copy !== id) send({ t: 'input', pane: id, data }); });

  // Clicking a pane makes it the active one; a mouse selection is copied as soon as it ends
  // (in copy mode it also becomes a paste buffer, like tmux).
  card.addEventListener('pointerdown', () => {
    if (state.options.mouse === 'off') return; // set mouse off: clicks never change the active pane
    if (!currentWin() || currentWin().active !== id) selectPane(id);
  }, true);
  body.addEventListener('mouseup', () => setTimeout(() => {
    if (!term.hasSelection()) return;
    const text = term.getSelection();
    copyText(text);
    if (state.copy === id) {
      if (state.cm) state.cm = { ...state.cm, mode: null, anchor: null, ownSel: false }; // the mouse took over the selection
      storeBuffer(text);
      renderStatus();
    }
  }, 0));

  pane = { id, info, term, fit, search, slot, card, head: { host, dot, pin, title, size, pipe }, body, bar: null, exitNote: null,
    themeName: themeName(state.options.theme) };
  state.panes.set(id, pane);
  updateHead(pane);
  if (state.popup && state.popup.pane === id) mountPopup();
  return pane;
}

function updateHead(pane) {
  const { info, head } = pane;
  head.host.className = hostBadgeClass(info.host, state.hosts);
  head.host.textContent = tagOf(info.host);
  head.host.title = info.host && info.host !== 'pc' ? `remote pane on ${hostName(info.host)} (ssh)` : 'local pane on the PC';
  head.dot.className = dotClass(info);
  head.dot.title = info.state === 'exited' ? `exited (${info.exitCode})`
    : info.state === 'reconnecting' ? `link to ${hostName(info.host)} lost - reconnecting (attempt ${info.reconnects || 1})`
      : info.state;
  head.title.textContent = info.title;
  head.title.title = `${info.title} - ${info.profile} in ${info.workspace} (${info.workspaceType})`
    + (info.session ? ` - tmux session ${info.session} on ${hostName(info.host)}` : '')
    + (info.customTitle === true ? ' - title set with select-pane -T' : '');
  // A pinned title (select-pane -T, stage 14): the shell's own titles do not replace it.
  const pinned = info.customTitle === true;
  head.pin.hidden = !pinned;
  head.pin.title = pinned ? `title set with select-pane -T; select-pane -T '' -t ${info.id} gives it back to the shell` : '';
  head.title.classList.toggle('pinned', pinned);
  head.size.textContent = `${info.cols}x${info.rows}`;
  const piped = state.pipes.get(info.id);
  head.pipe.hidden = !piped;
  head.pipe.title = piped ? `pipe-pane: this pane's output is appended to pipes/${piped} in the hub's run folder (ANSI-stripped, masked). pipe-pane -t ${info.id} stops it` : '';
  pane.card.classList.toggle('alert', info.state === 'needs_input');
  if (info.state === 'exited' && !pane.exitNote) {
    pane.exitNote = el('div', 'exit-note', `exited (${info.exitCode}) - ${info.popup ? 'prefix Esc closes the popup' : 'prefix x closes'}`);
    pane.body.append(pane.exitNote);
  }
}

function dropPane(id) {
  const pane = state.panes.get(id);
  if (!pane) return;
  if (state.copy === id) { state.copy = null; state.cm = null; }
  if (state.searching === id) state.searching = null;
  pane.term.dispose();
  pane.slot.remove();
  state.panes.delete(id);
  state.sizeReq.delete(id);
}

function applySize(pane, cols, rows) {
  if (pane.term.cols !== cols || pane.term.rows !== rows) {
    pane.term.write('', () => pane.term.resize(cols, rows)); // in stream order, like the hub
  }
}

// ---------------------------------------------------------------- sizing
// Fit runs only after something local changed the space a pane has: layout, window size,
// drawer, gutter drag, zoom, hello. Never in reply to a 'pane' size update, or two clients
// of different sizes would resize each other forever.

let fitFrame = 0;
function scheduleFit() {
  cancelAnimationFrame(fitFrame);
  fitFrame = requestAnimationFrame(fitVisible);
}

function fitVisible() {
  const win = currentWin();
  const ids = win ? stageRects(win).panes.map((r) => r.pane) : [];
  if (state.popup) ids.push(state.popup.pane); // the popup box has a size of its own
  for (const id of ids) {
    const pane = state.panes.get(id);
    if (!pane) continue;
    const want = resizeRequest(pane.fit.proposeDimensions(), pane.info, state.sizeReq.get(id));
    if (!want) continue;
    state.sizeReq.set(id, want);
    send({ t: 'resize', pane: id, ...want });
  }
}

// Rough size of the whole stage in cells, for a pane that gets a new window.
function stageCells() {
  const box = $('cards').getBoundingClientRect();
  for (const pane of state.panes.values()) {
    const w = pane.term.element && pane.term.element.parentElement;
    if (!w || !w.clientWidth || !pane.term.cols) continue;
    const cw = w.clientWidth / pane.term.cols;
    const ch = w.clientHeight / pane.term.rows;
    if (!cw || !ch) continue;
    return { cols: Math.max(20, Math.floor((box.width - 24) / cw)), rows: Math.max(5, Math.floor((box.height - 40) / ch)) };
  }
  return { cols: Math.max(40, Math.floor((box.width - 24) / 8.4)), rows: Math.max(10, Math.floor((box.height - 40) / 17)) };
}

// ---------------------------------------------------------------- layout changes

function commitLayout(next) {
  state.layout = next;
  render();
  scheduleFit();
  send({ t: 'layout', layout: next });
}

function selectPane(id) {
  if (!L.windowOfPane(state.layout, id)) return;
  commitLayout(L.selectPane(state.layout, id));
  focusActive(true);
}

function newWindow(workspace) {
  const req = ++state.req;
  const ws = workspace || state.catalog.defaults.workspace;
  state.pending.set(req, { kind: 'window', workspace: ws });
  send({ t: 'spawn', req, profile: $('profile').value || state.catalog.defaults.profile, workspace: ws, ...stageCells() });
}

function splitFrom(id, dir) {
  const target = state.panes.get(id);
  if (!target) return;
  const req = ++state.req;
  state.pending.set(req, { kind: 'split', target: id, dir });
  send({ t: 'spawn', req, profile: target.info.profile, workspace: target.info.workspace, ...splitSize(target.info.cols, target.info.rows, dir) });
}

function placeSpawned(entry, info) {
  if (entry && entry.kind === 'split' && L.windowOfPane(state.layout, entry.target)) {
    return L.splitPane(state.layout, entry.target, info.id, entry.dir);
  }
  return L.addWindow(state.layout, { pane: info.id, workspace: info.workspace });
}

function askClose(id) {
  const pane = state.panes.get(id);
  if (!pane) return;
  if (pane.info.state === 'exited') { send({ t: 'close', pane: id }); return; }
  ask(`close pane ${id} (${pane.info.title})? y/n`, () => send({ t: 'close', pane: id }));
}

// ---------------------------------------------------------------- rendering

function render() {
  renderTree();
  renderStage();
  renderStatus();
  renderDrawer();
}

function renderTree() {
  const tree = $('tree');
  tree.replaceChildren();
  const { layout, catalog } = state;
  const wsIds = catalog.workspaces.map((w) => w.id);
  for (const w of layout.windows) if (w.workspace && !wsIds.includes(w.workspace)) wsIds.push(w.workspace);
  for (const wsId of wsIds) {
    const meta = catalog.workspaces.find((w) => w.id === wsId) || { id: wsId, type: 'general' };
    const box = el('div', 'ws');
    const row = el('div', 'ws-row');
    const add = el('button', 'icon add', '+');
    add.title = `New window in ${wsId}`;
    add.addEventListener('click', () => newWindow(wsId));
    row.append(el('span', 'ws-name', wsId), el('span', `ws-type ${meta.type}`, meta.type), el('span', 'grow'));
    if (meta.runtime) {
      // Added from the sidebar (run/workspaces.json): it can be removed here too.
      const del = el('button', 'icon del', '\u00d7');
      del.type = 'button';
      del.title = `Remove workspace ${wsId} (its panes must be closed)`;
      del.addEventListener('click', () => ask(`remove workspace ${wsId}? y/n`, () => send({ t: 'workspace-remove', name: wsId })));
      row.append(del);
    }
    row.append(add);
    box.append(row);
    layout.windows.forEach((win, index) => {
      if (win.workspace !== wsId) return;
      const ids = L.leaves(win.root);
      const wr = el('button', 'win-row' + (win.id === layout.current ? ' current' : ''));
      wr.type = 'button';
      if (ids.some((id) => { const p = state.panes.get(id); return p && p.info.state === 'needs_input'; })) wr.classList.add('alert');
      wr.append(el('span', 'idx', String(index + baseIndex())), el('span', 'label', windowLabel(win, titleOf)));
      if (win.zoom) wr.append(el('span', 'zoomed', 'Z'));
      // monitor-activity / monitor-silence (stage 11): # and ~ from the hub, never on the current window.
      const marks = win.id === layout.current ? '' : alertMarks(state.alerts.get(win.id));
      if (marks) { const a = el('span', 'alerted', marks); a.title = alertTitle(state.alerts.get(win.id)); wr.append(a); }
      const sync = syncOf(win);
      if (sync) { const s = el('span', `synced ${sync.cls}`, sync.short); s.title = `${sync.text}: ${sync.title}`; wr.append(s); }
      wr.title = 'Click to show, double-click to rename';
      wr.addEventListener('click', () => { commitLayout(L.selectWindow(state.layout, win.id)); focusActive(true); });
      // Stage 14: the same inline prompt as Ctrl+B , (no window.prompt()).
      wr.addEventListener('dblclick', () => openRename(L.findWindow(state.layout, win.id)));
      box.append(wr);
      if (ids.length > 1) {
        for (const id of ids) {
          const p = state.panes.get(id);
          if (!p) continue;
          const pr = el('button', 'pane-row' + (id === win.active ? ' active' : ''));
          pr.type = 'button';
          pr.append(hostBadge(p.info.host), el('span', dotClass(p.info)), el('span', 'label', p.info.title));
          pr.addEventListener('click', () => selectPane(id));
          box.append(pr);
        }
      }
    });
    tree.append(box);
  }
  $('side-sub').textContent = `${state.panes.size} pane${state.panes.size === 1 ? '' : 's'}`;
}

const pct = (f) => `${(f * 100).toFixed(4)}%`;

function placeSlots(win) {
  const rects = stageRects(win);
  const shown = new Set();
  for (const r of rects.panes) {
    const pane = state.panes.get(r.pane);
    if (!pane) continue;
    shown.add(r.pane);
    const s = pane.slot.style;
    pane.slot.classList.remove('off');
    s.left = pct(r.x); s.top = pct(r.y); s.width = pct(r.w); s.height = pct(r.h);
  }
  for (const [id, pane] of state.panes) {
    if (pane.info.popup) continue; // the popup box places it (mountPopup)
    if (!shown.has(id)) { pane.slot.classList.add('off'); pane.slot.removeAttribute('style'); }
    pane.card.classList.toggle('active', !!win && win.active === id);
  }
  return rects;
}

function placeGutter(div, g) {
  const s = div.style;
  if (g.dir === 'row') { s.left = pct(g.at); s.top = pct(g.y); s.height = pct(g.h); s.width = ''; }
  else { s.top = pct(g.at); s.left = pct(g.x); s.width = pct(g.w); s.height = ''; }
}

function renderStage() {
  if (state.drag) return; // the drag moves things itself
  const win = currentWin();
  const rects = placeSlots(win);
  for (const g of $('cards').querySelectorAll('.gutter')) g.remove();
  for (const g of rects.gutters) {
    const div = el('div', `gutter ${g.dir}`);
    placeGutter(div, g);
    div.addEventListener('pointerdown', (ev) => startDrag(ev, div, g, win.id));
    $('cards').append(div);
  }
  $('empty').hidden = state.layout.windows.length > 0;
  if (win && win.active !== state.focused) focusActive(false);
}

function startDrag(ev, div, g, winId) {
  if (ev.button !== 0 || state.options.mouse === 'off') return;
  ev.preventDefault();
  div.setPointerCapture(ev.pointerId);
  div.classList.add('drag');
  document.body.classList.add('dragging', g.dir);
  const box = $('cards').getBoundingClientRect();
  const base = state.layout;
  const key = g.path.join('.') + ':' + g.index;
  state.drag = { winId };
  const move = (e) => {
    const f = g.dir === 'row' ? (e.clientX - box.left) / box.width : (e.clientY - box.top) / box.height;
    const frac = g.dir === 'row' ? (f - g.x) / g.w : (f - g.y) / g.h;
    state.layout = L.setBoundary(base, winId, g.path, g.index, frac);
    const rects = placeSlots(L.findWindow(state.layout, winId));
    const now = rects.gutters.find((x) => x.path.join('.') + ':' + x.index === key);
    if (now) placeGutter(div, now);
  };
  const up = () => {
    div.removeEventListener('pointermove', move);
    div.removeEventListener('pointerup', up);
    div.removeEventListener('pointercancel', up);
    document.body.classList.remove('dragging', 'row', 'col');
    state.drag = null;
    state.queued = null; // our drop replaces whatever arrived meanwhile
    commitLayout(state.layout);
    focusActive(true);
  };
  div.addEventListener('pointermove', move);
  div.addEventListener('pointerup', up);
  div.addEventListener('pointercancel', up);
}

// + Workspace form in the sidebar (stage 9). The hub checks everything again and keeps the
// folders to itself; the page only ever learns the name and the type.
function toggleWorkspaceForm(open = !$('ws-form-host').hasChildNodes()) {
  const host = $('ws-form-host');
  if (!open) { host.replaceChildren(); return; }
  const form = el('form', 'ws-form');
  const input = (id, ph, title) => { const i = el('input'); i.id = id; i.placeholder = ph; i.title = title; i.autocomplete = 'off'; i.spellcheck = false; return i; };
  const name = input('ws-name', 'name (a-z 0-9 _ -)', '1-32 characters: a-z 0-9 _ -');
  name.maxLength = 32;
  const type = el('select');
  type.id = 'ws-type';
  for (const t of ['general', 'bugbounty']) { const o = el('option', '', t); o.value = t; type.append(o); }
  const cwd = input('ws-cwd', 'PC folder (C:\\... or ~)', 'Must exist on the PC');
  const mac = input('ws-mac', 'Mac folder (optional, ~/...)', '~, ~/... or /...; empty = the Mac home');
  const err = el('div', 'bad');
  const ok = el('button', '', 'Add'); ok.type = 'submit';
  const cancel = el('button', '', 'Cancel'); cancel.type = 'button';
  cancel.addEventListener('click', () => toggleWorkspaceForm(false));
  const row1 = el('div', 'row'); row1.append(name, type);
  const row2 = el('div', 'row'); row2.append(ok, cancel);
  form.append(row1, cwd, mac, err, row2);
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    if (!/^[a-z0-9_-]{1,32}$/.test(name.value.trim())) { err.textContent = 'name: 1-32 of a-z 0-9 _ -'; return; }
    err.textContent = '';
    send({ t: 'workspace-add', name: name.value.trim(), type: type.value, cwd: cwd.value.trim(), ...(mac.value.trim() ? { macCwd: mac.value.trim() } : {}) });
  });
  host.replaceChildren(form);
  name.focus();
}

function renderStatus() {
  $('windows').textContent = state.layout.windows.length ? statusWindows(state.layout, titleOf, 24, baseIndex(), (id) => state.alerts.get(id)) : '-';
  // synchronize-panes (stage 11): the current window's badge; a window on two or more hosts warns
  // (SYNC [PC+VPS], SYNC [MIXED]).
  const sync = syncOf(currentWin());
  const chip = $('chip-sync');
  chip.hidden = !sync;
  if (sync) { chip.textContent = sync.text; chip.className = `chip ${sync.cls}`; chip.title = sync.title; }
  $('chip-prefix').hidden = !state.prefix.armed;
  $('chip-copy').hidden = state.copy === null;
  $('chip-search').hidden = state.searching === null;
  $('chip-popup').hidden = !state.popup;
  const msg = $('msg');
  if (state.ask) { msg.textContent = state.ask.text; msg.className = 'seg msg ask'; }
  else if (state.copy !== null && !state.msgTimer) {
    const p = state.panes.get(state.copy);
    msg.textContent = state.cm && p ? `${CM.copyStatus(state.cm, p.term.buffer.active.length)}  ${COPY_HELP}` : COPY_HELP;
    msg.className = 'seg msg';
  }
  else if (!state.msgTimer) { msg.textContent = ''; msg.className = 'seg msg'; }
}

function flash(text) {
  clearTimeout(state.msgTimer);
  $('msg').className = 'seg msg';
  $('msg').textContent = text;
  state.msgTimer = setTimeout(() => { state.msgTimer = null; renderStatus(); }, 2500);
}

function ask(text, yes) {
  state.ask = { text, yes };
  clearTimeout(state.msgTimer);
  state.msgTimer = null;
  renderStatus();
}

function renderDrawer() {
  $('app').classList.toggle('drawer-closed', !state.drawerOpen);
  $('drawer-toggle').classList.toggle('on', state.drawerOpen);
  const win = currentWin();
  const wsId = win ? win.workspace : state.catalog.defaults.workspace;
  const meta = state.catalog.workspaces.find((w) => w.id === wsId);
  const type = meta ? meta.type : 'general';
  // The target bar belongs to bugbounty workspaces only; elsewhere the stage gets its height back
  // (the ResizeObserver on #cards refits the panes).
  const bar = showTargetBar(type);
  $('app').classList.toggle('no-tbar', !bar);
  $('tbar').hidden = !bar;
  const tabs = drawerTabs(type);
  const sel = tabs.find((t) => t.id === state.drawerTab[type]) || tabs[0];
  // Signals shown in an open tab on a visible page count as read.
  if (state.drawerOpen && type === 'bugbounty' && sel.id === 'signals' && document.visibilityState === 'visible') {
    state.signalsRead = Math.max(state.signalsRead, maxSignal(state.signals));
  }
  const unread = type === 'bugbounty' ? unreadCount(state.signals, state.signalsRead) : 0;
  const nav = $('drawer-tabs');
  nav.replaceChildren(...tabs.map((t) => {
    const b = el('button', t.id === sel.id ? 'on' : '', t.label);
    b.type = 'button';
    if (t.id === 'signals' && unread) b.append(badge(unread));
    b.addEventListener('click', () => { state.drawerTab[type] = t.id; renderDrawer(); });
    return b;
  }));
  // The drawer button carries the badge too, so a closed drawer still shows new signals.
  $('drawer-toggle').replaceChildren('drawer', ...(unread ? [badge(unread)] : []));
  const note = el('div', 'ws-note', `workspace: ${wsId || '-'} (${type})`);
  // The Burp feed watches only while its tab is open in a bugbounty workspace with the drawer open.
  setBurpWatch(state.drawerOpen && type === 'bugbounty' && sel.id === 'burp');
  if (sel.id === 'signals') { $('drawer-body').replaceChildren(signalsView(), note); return; }
  if (sel.id === 'scope') {
    const hadFocus = document.activeElement && document.activeElement.id === 'scope-host';
    $('drawer-body').replaceChildren(scopeView(), note);
    if (hadFocus) $('scope-host').focus();
    return;
  }
  if (sel.id === 'burp') { $('drawer-body').replaceChildren(burpView(), note); return; }
  if (sel.id === 'diff') {
    // First look at a workspace's diff asks the hub; Refresh asks again.
    if (state.diff.workspace !== wsId && state.drawerOpen && wsId) requestGitStatus(wsId);
    $('drawer-body').replaceChildren(diffView(), note);
    return;
  }
  if (sel.id === 'preview') {
    // The view is kept across renders: detaching an iframe reloads it.
    const view = previewView();
    const body = $('drawer-body');
    if (view.parentNode !== body) body.replaceChildren(view, note);
    else body.querySelector('.ws-note')?.replaceWith(note);
    return;
  }
  const ph = el('div', 'placeholder');
  ph.append(el('h3', '', sel.label), el('p', '', sel.note));
  $('drawer-body').replaceChildren(ph, note);
}

// Preview tab (general workspaces): a loopback dev server in an iframe. ui.js previewUrl is the
// lock (127.0.0.1 / localhost, port 1024-65535, never qmux or Burp); the CSP frame-src backs it.
// The default host is the loopback name qmux is NOT served on, so qmux's cookie (host-only,
// any port) never rides along; the iframe is also credentialless where the browser supports it.
function previewView() {
  if (state.previewView) return state.previewView;
  const p = state.preview;
  const box = el('div', 'preview-view');
  const form = el('form', 'preview-form');
  const host = el('select');
  for (const h of PREVIEW_HOSTS) { const o = el('option', '', h); o.value = h; host.append(o); }
  host.value = p.host;
  host.title = 'Loopback name of the dev server';
  const port = el('input');
  port.id = 'preview-port'; port.placeholder = 'port'; port.inputMode = 'numeric'; port.size = 6;
  port.autocomplete = 'off'; port.spellcheck = false; port.value = p.port;
  const path = el('input');
  path.id = 'preview-path'; path.placeholder = '/'; path.autocomplete = 'off'; path.spellcheck = false; path.value = p.path;
  const go = el('button', '', 'Reload'); go.type = 'submit'; go.title = 'Load (or reload) the page';
  const open = el('button', '', 'Open'); open.type = 'button'; open.title = 'Open the page in a new browser tab';
  form.append(host, port, path, go, open);
  const msg = el('div', 'preview-msg muted', 'Enter the port of a local dev server (1024-65535).');
  const frame = el('iframe', 'preview-frame');
  frame.setAttribute('credentialless', '');
  frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-modals');
  frame.referrerPolicy = 'no-referrer';
  frame.title = 'Preview';
  frame.hidden = true;
  const check = () => {
    p.host = host.value; p.port = port.value.trim(); p.path = path.value.trim() || '/';
    localStorage.setItem('qmux.preview', JSON.stringify({ host: p.host, port: p.port, path: p.path }));
    return previewUrl({ host: p.host, port: p.port, path: p.path }, location.port || 80);
  };
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const r = check();
    if (!r.ok) { msg.className = 'preview-msg bad'; msg.textContent = r.why; frame.hidden = true; frame.removeAttribute('src'); return; }
    msg.className = 'preview-msg muted';
    msg.textContent = `${r.url} - a blank frame means the server forbids framing; use Open.`;
    frame.hidden = false;
    // Same URL twice: a fresh src reloads it.
    frame.src = 'about:blank';
    setTimeout(() => { frame.src = r.url; }, 0);
  });
  open.addEventListener('click', () => {
    const r = check();
    if (!r.ok) { msg.className = 'preview-msg bad'; msg.textContent = r.why; return; }
    window.open(r.url, '_blank', 'noopener,noreferrer');
  });
  box.append(form, msg, frame);
  state.previewView = box;
  return box;
}

// Git Diff tab (general workspaces): the hub runs git read-only in the workspace's PC folder and
// sends relative names, the branch and masked diff text. Nothing here reaches the file system.
function requestGitStatus(wsId) {
  state.diff = { workspace: wsId, status: { pending: true }, sel: state.diff.workspace === wsId ? state.diff.sel : null, text: null };
  send({ t: 'git-status', workspace: wsId });
}

function requestGitDiff(file) {
  state.diff.sel = file;
  state.diff.text = { pending: true, file };
  send({ t: 'git-diff', workspace: state.diff.workspace, file });
}

function diffLines(text) {
  const pre = el('pre', 'diff-text');
  for (const line of text.split('\n')) {
    const cls = line.startsWith('@@') ? 'hunk'
      : /^(\+\+\+|---|diff |index |# |new file|deleted file|similarity|rename |old mode|new mode)/.test(line) ? 'meta'
        : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : '';
    pre.append(el('span', cls, `${line}\n`));
  }
  return pre;
}

function diffView() {
  const box = el('div', 'diff-view');
  const st = state.diff.status;
  const head = el('div', 'diff-head');
  const refresh = el('button', '', 'Refresh');
  refresh.type = 'button';
  refresh.title = 'Run git status again';
  refresh.addEventListener('click', () => { requestGitStatus(state.diff.workspace); renderDrawer(); if (state.diff.sel) requestGitDiff(state.diff.sel); });
  const branch = el('span', 'branch', st && st.repo ? `branch: ${st.branch || '?'}` : '');
  head.append(branch, refresh);
  box.append(head);
  if (!st || st.pending) { box.append(el('p', 'muted', 'reading git status...')); return box; }
  if (st.ok === false) { box.append(el('p', 'bad', st.error)); return box; }
  if (!st.repo) { box.append(el('p', 'muted', 'This workspace folder is not a git repository.')); return box; }
  if (!st.files.length) { box.append(el('p', 'muted', 'Working tree clean.')); return box; }
  const list = el('div', 'diff-files');
  for (const f of st.files) {
    const row = el('button', `diff-file${f.file === state.diff.sel ? ' on' : ''}`);
    row.type = 'button';
    row.title = f.from ? `${f.from} -> ${f.file}` : f.file;
    row.append(el('span', 'xy', `${f.x}${f.y}`), el('span', 'f', f.from ? `${f.from} -> ${f.file}` : f.file));
    row.addEventListener('click', () => { requestGitDiff(f.file); renderDrawer(); });
    list.append(row);
  }
  box.append(list);
  if (st.truncated) box.append(el('p', 'muted', 'more files changed than shown'));
  const d = state.diff.text;
  if (d && d.file === state.diff.sel) {
    if (d.pending) box.append(el('p', 'muted', 'reading diff...'));
    else if (d.ok === false) box.append(el('p', 'bad', d.error));
    else {
      if (d.note) box.append(el('p', 'muted', d.note));
      if (d.diff) box.append(diffLines(d.diff));
      if (d.truncated) box.append(el('p', 'muted', 'diff cut at 256 KB'));
    }
  }
  return box;
}

function setBurpWatch(on) {
  if (on === state.burpWatching) return;
  state.burpWatching = on;
  send({ t: 'burp-watch', on });
}

// Burp tab: the quiet feed and the three actions on the selected request.
function burpView() {
  const box = el('div', 'burp-view');
  if (!state.target) {
    box.append(el('p', 'muted', 'Pick a target in the top bar. The quiet in-scope feed starts then.'));
    return box;
  }
  if (state.burpDown) box.append(el('p', 'bad', 'Burp MCP is not answering on its loopback port. Open Burp and enable its MCP server.'));
  const head = el('div', 'burp-head');
  if (state.burpDropped) {
    const d = state.burpDropped;
    head.append(el('span', 'muted', `hidden: ${d.outOfScope} out of scope, ${d.static} static, ${d.duplicate} repeats`));
  }
  box.append(head);

  const list = el('div', 'burp-list');
  if (!state.burp.length) list.append(el('p', 'muted', 'Waiting for in-scope requests through Burp...'));
  for (const e of state.burp.slice(-200).reverse()) {
    const row = el('button', `burp-row${e.sig === state.burpSel ? ' on' : ''}`);
    row.type = 'button';
    const cls = e.status >= 500 ? 'bad' : e.status >= 400 ? 'warn' : 'ok';
    row.append(el('span', 'm', e.method), el('span', `s ${cls}`, String(e.status || '-')), el('span', 'p', `${e.host}${e.path}`));
    for (const f of e.flags || []) row.append(el('span', `flag ${f === '5xx' || f === '4xx' ? 'warn' : 'ok'}`, f));
    row.addEventListener('click', () => { state.burpSel = e.sig; renderDrawer(); });
    list.append(row);
  }
  box.append(list);

  const sel = state.burp.find((e) => e.sig === state.burpSel);
  if (sel) {
    const act = el('div', 'burp-actions');
    const mkBtn = (label, fn) => { const b = el('button', '', label); b.type = 'button'; b.addEventListener('click', fn); return b; };
    act.append(
      mkBtn('Send to Repeater', () => send({ t: 'burp-repeater', sig: sel.sig })),
      mkBtn('Save as evidence', () => send({ t: 'burp-evidence', sig: sel.sig })),
    );
    if (!state.target || state.target.rules.automatedAllowed !== false) {
      act.append(mkBtn('BOLA diff (A/B/unauth)', () => { state.bola = { pending: true }; renderDrawer(); send({ t: 'burp-bola', sig: sel.sig }); }));
    } else {
      act.append(el('span', 'muted', 'BOLA diff off: rules.md is manual-only'));
    }
    box.append(act);

    const det = el('div', 'burp-detail');
    det.append(el('h4', '', `${sel.method} ${sel.host}${sel.path}`));
    for (const l of sel.reqHeaderLines || []) det.append(el('div', 'hl', l));
    if (sel.bodyPreview) det.append(el('pre', 'body', sel.bodyPreview));
    box.append(det);
  }

  if (state.bola) {
    const b = el('div', 'bola-result');
    if (state.bola.pending) b.append(el('span', 'muted', 'running BOLA diff...'));
    else if (state.bola.ok === false) b.append(el('span', 'bad', state.bola.error));
    else if (state.bola.result) {
      const r = state.bola.result;
      const sev = r.severity === 'critical' || r.severity === 'high' ? 'bad' : r.severity === 'medium' ? 'warn' : 'ok';
      b.append(el('div', `verdict ${sev}`, `${r.verdict} (${r.severity})`));
      b.append(el('div', 'muted', `A ${r.statuses?.a ?? '-'} / B ${r.statuses?.b ?? '-'} / unauth ${r.statuses?.unauth ?? '-'}`));
      for (const reason of r.reasons || []) b.append(el('div', 'reason', reason));
    }
    box.append(b);
  }
  return box;
}

function badge(n) {
  const b = el('span', 'badge', n > 99 ? '99+' : String(n));
  b.title = `${n} unread signal${n === 1 ? '' : 's'}`;
  return b;
}

// Clicking a signal shows the pane it came from, if that pane is still open.
function focusSignal(e) {
  if (e.pane === null || e.pane === undefined) { flash(`${signalWhere(e, state.hosts)}: no pane to show`); return; }
  if (!state.panes.has(e.pane) || !L.windowOfPane(state.layout, e.pane)) { flash(`pane ${e.pane} is closed`); return; }
  selectPane(e.pane);
}

// Signals tab: pinned hits, most severe first. Lines arrive masked from the hub.
function signalsView() {
  const box = el('div', 'sig-view');
  const head = el('div', 'sig-head');
  head.append(el('span', 'muted', `${state.signals.length} signal${state.signals.length === 1 ? '' : 's'}${state.target ? ` - ${state.target.name}` : ''}`
    + (state.signalLib ? ` - patterns: ${state.signalLib}` : '')));
  const clear = el('button', '', 'Clear');
  clear.type = 'button';
  clear.title = 'Empty the board for every client';
  clear.disabled = !state.signals.length;
  clear.addEventListener('click', () => send({ t: 'signals-clear' }));
  head.append(el('span', 'grow'), clear);
  box.append(head);
  if (!state.signals.length) {
    const where = [...state.hosts.values()].map((h) => `[${h.label}]`).join(', ');
    box.append(el('p', 'muted', `No signals yet. Output of the bugbounty panes (${where}) and LIKELY_BOLA / UNAUTH_ACCESS results of BOLA diff land here.`));
    return box;
  }
  const list = el('div', 'sig-list');
  for (const e of state.signals) {
    const row = el('button', `sig-row ${signalClass(e.rank)}${e.n > state.signalsRead ? ' new' : ''}`);
    row.type = 'button';
    const from = signalWhere(e, state.hosts);
    row.title = `${e.label} - ${from} - ${e.ts || ''}\nclick to show the pane`;
    const top = el('div', 'sig-top');
    top.append(el('span', 'sig-pat', e.pattern), el('span', 'sig-label', e.label), el('span', 'grow'), el('span', 'sig-src', from));
    row.append(top, el('div', 'sig-line', e.line));
    row.addEventListener('click', () => focusSignal(e));
    list.append(row);
  }
  box.append(list);
  return box;
}

// Scope tab: the active target's scope.txt and rules.md in numbers, and a host check.
function scopeView() {
  const box = el('div', 'scope-view');
  const t = state.target;
  if (!t) {
    box.append(el('h3', '', 'No target'), el('p', 'muted', 'Pick a target in the top bar. Its scope.txt and rules.md are read from the targets folder.'));
    return box;
  }
  const dl = el('dl');
  const row = (k, v, cls) => dl.append(el('dt', '', k), el('dd', cls || '', String(v)));
  box.append(el('h3', '', t.name));
  if (t.hasScope) {
    row('in scope', `${t.scope.hosts} hosts, ${t.scope.wildcards} wildcards`, 'ok');
    row('!out of scope', t.scope.outOfScope);
    row('path-only', t.scope.pathOnly);
    if (t.scope.ignored) row('ignored lines', t.scope.ignored);
  } else {
    row('scope.txt', 'missing: every host is out of scope', 'bad');
  }
  row('rules.md', t.hasRules ? 'present' : 'missing (1 RPS default)', t.hasRules ? '' : 'bad');
  row('automation', t.rules.automatedAllowed ? 'allowed' : 'forbidden (manual only)', t.rules.automatedAllowed ? 'ok' : 'bad');
  row('rps', `${t.rules.maxRPS}/s`);
  if (t.rules.notes) row('notes', t.rules.notes);
  row('matcher', state.scopeLib || '-');
  box.append(dl);
  const form = el('form');
  const input = el('input');
  input.id = 'scope-host';
  input.placeholder = 'host or URL to check';
  input.spellcheck = false;
  input.autocomplete = 'off';
  input.value = state.scopeInput;
  input.addEventListener('input', () => { state.scopeInput = input.value; });
  const btn = el('button', '', 'check');
  btn.type = 'submit';
  form.append(input, btn);
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const host = input.value.trim();
    if (host) send({ t: 'scope-check', target: t.name, host });
  });
  box.append(form);
  const r = state.scopeResult;
  if (r && r.target === t.name) {
    box.append(el('div', `result ${r.ok ? 'ok' : 'bad'}`, r.ok ? `IN SCOPE: ${r.host} (via ${r.via})` : `OUT: ${r.why}`));
  }
  // Shortlist hand-off: Mac -> PC only, into targets/<t>/recon/shortlist.json.
  const sl = el('div', 'shortlist');
  sl.append(el('h3', '', 'Shortlist'));
  const sync = el('button', '', 'Sync shortlist from the Mac');
  sync.type = 'button';
  sync.title = `Copies ${t.name}/shortlist.json from the Mac's recon folder (macTargetsDir) to targets/${t.name}/recon/shortlist.json here (one way, Mac -> PC)`;
  sync.disabled = !!(state.shortlist && state.shortlist.pending);
  sync.addEventListener('click', () => { state.shortlist = { pending: true, target: t.name }; renderDrawer(); send({ t: 'shortlist-sync' }); });
  const last = state.shortlist && (state.shortlist.pending || state.shortlist.target === t.name) ? state.shortlist : null;
  const line = shortlistLine(last);
  sl.append(sync, el('div', `result ${line.cls}`, line.text));
  box.append(sl);
  return box;
}

function fillTargets() {
  const sel = $('target');
  const opts = [el('option', '', '(none)')];
  opts[0].value = '';
  for (const t of state.targets) {
    const o = el('option', '', t.hasScope ? t.name : `${t.name} (no scope.txt)`);
    o.value = t.name;
    opts.push(o);
  }
  sel.replaceChildren(...opts);
  sel.value = state.target ? state.target.name : '';
}

function renderBar() {
  const remotes = remoteStates([...state.panes.values()].map((p) => p.info), state.hosts, state.tunnel);
  $('tbar-segs').replaceChildren(...barSegments({ target: state.target, status: state.status, remotes }).map((s) => {
    const e = el('span', `seg ${s.cls}${s.key === 'remote' || s.key.startsWith('host-') ? ' link' : ''}`, s.text);
    e.title = s.title;
    return e;
  }));
}

function setDrawer(open) {
  state.drawerOpen = open;
  localStorage.setItem('qmux.drawer', open ? '1' : '0');
  renderDrawer();
  scheduleFit();
}

function focusActive(force) {
  // An open popup takes the keys; once it closes, the window's active pane gets them back.
  const pane = (state.popup && state.panes.get(state.popup.pane)) || activePane();
  if (!pane || state.searching !== null || state.detached || !$('overlay').hidden) return;
  const tag = document.activeElement && document.activeElement.tagName;
  if (!force && (tag === 'INPUT' || tag === 'SELECT')) return;
  state.focused = pane.id;
  pane.term.focus();
}

// ---------------------------------------------------------------- search and copy

function openSearch(id) {
  const pane = state.panes.get(id);
  if (!pane) return;
  if (state.searching !== null && state.searching !== id) closeSearch();
  if (!pane.bar) {
    const bar = el('div', 'searchbar');
    const input = el('input');
    input.type = 'text';
    input.placeholder = 'search';
    input.spellcheck = false;
    const count = el('span', 'count');
    const prev = el('button', '', 'prev');
    const next = el('button', '', 'next');
    const close = el('button', 'icon', 'x');
    prev.type = next.type = close.type = 'button';
    const opts = (incremental) => ({ incremental, decorations: { ...currentTheme().search } });
    input.addEventListener('input', () => pane.search.findNext(input.value, opts(true)));
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') { ev.preventDefault(); if (ev.shiftKey) pane.search.findPrevious(input.value, opts(false)); else pane.search.findNext(input.value, opts(false)); }
      else if (ev.key === 'Escape') { ev.preventDefault(); closeSearch(); }
    });
    prev.addEventListener('click', () => pane.search.findPrevious(input.value, opts(false)));
    next.addEventListener('click', () => pane.search.findNext(input.value, opts(false)));
    close.addEventListener('click', () => closeSearch());
    pane.search.onDidChangeResults(({ resultIndex, resultCount }) => {
      count.textContent = resultCount ? `${resultIndex + 1}/${resultCount}` : (input.value ? '0' : '');
    });
    bar.append(input, count, prev, next, close);
    pane.bar = { bar, input, count };
  }
  pane.body.append(pane.bar.bar);
  state.searching = id;
  pane.bar.input.focus();
  pane.bar.input.select();
  renderStatus();
}

function closeSearch() {
  const pane = state.panes.get(state.searching);
  state.searching = null;
  if (pane && pane.bar) {
    pane.search.clearDecorations();
    pane.term.clearSelection(); // the last match is selected; copy mode should not pick it up
    pane.bar.bar.remove();
  }
  renderStatus();
  if (pane) { state.focused = pane.id; pane.term.focus(); }
}

// vi copy mode (stage 11). The model (cursor, selection, counts, search) lives in state.cm and
// moves by copymode.js; here it is drawn: the viewport follows the cursor, the cursor is a
// one-cell decoration, v / V are an xterm.js selection. Lines are read from the buffer lazily.
function copySource(term) {
  const buf = term.buffer.active;
  return { count: buf.length, line: (i) => { const l = buf.getLine(i); return l ? l.translateToString(true) : ''; } };
}

function enterCopy(id) {
  const pane = state.panes.get(id);
  if (!pane) return;
  if (state.copy !== null) leaveCopy();
  state.copy = id;
  const buf = pane.term.buffer.active;
  // At the bottom the copy cursor starts on the terminal cursor; scrolled up, on the last visible row.
  const atBottom = buf.viewportY >= buf.baseY;
  state.cm = {
    ...CM.initCopy({ row: atBottom ? buf.baseY + buf.cursorY : buf.viewportY + pane.term.rows - 1, col: atBottom ? buf.cursorX : 0, top: buf.viewportY }, copySource(pane.term)),
    ownSel: false,
  };
  pane.card.classList.add('copy');
  drawCopy(pane);
  renderStatus();
}

function leaveCopy() {
  const pane = state.panes.get(state.copy);
  state.copy = null;
  state.cm = null;
  if (pane) {
    clearCopyCursor(pane);
    pane.card.classList.remove('copy');
    pane.term.clearSelection();
    pane.term.scrollToBottom();
  }
  renderStatus();
}

function clearCopyCursor(pane) {
  if (pane.cmCursor) { try { pane.cmCursor.dispose(); } catch { /* already gone */ } }
  pane.cmCursor = null;
}

function drawCopy(pane) {
  const m = state.cm;
  if (!m) return;
  const { term } = pane;
  const buf = term.buffer.active;
  if (buf.viewportY !== m.top) term.scrollToLine(m.top);
  const sel = CM.selectionRange(m);
  if (sel) {
    if (sel.mode === 'line') term.selectLines(sel.start.row, sel.end.row);
    else term.select(Math.min(sel.start.col, term.cols - 1), sel.start.row, CM.cellLength(sel, term.cols));
    state.cm.ownSel = true;
  } else if (m.ownSel) {
    term.clearSelection(); // only our own v / V selection; a mouse selection stays for y
    state.cm.ownSel = false;
  }
  // The copy cursor: a one-cell decoration on its buffer row (a marker counts from the terminal cursor).
  clearCopyCursor(pane);
  try {
    const marker = term.registerMarker(m.row - (buf.baseY + buf.cursorY));
    if (marker) {
      const deco = term.registerDecoration({ marker, x: Math.min(m.col, term.cols - 1), width: 1, backgroundColor: '#f2a65a', foregroundColor: '#15110e', layer: 'top' });
      pane.cmCursor = { dispose: () => { if (deco) deco.dispose(); marker.dispose(); } };
    }
  } catch { /* no decoration support: the status line still shows the position */ }
}

// Copies to the clipboard and keeps the text as a paste buffer on the hub (memory only).
function storeBuffer(text) {
  if (!text) return;
  if (new TextEncoder().encode(text).length > 64 * 1024) { flash('copied; too big for a paste buffer (64 kB at most)'); return; }
  send({ t: 'buffer-set', text, req: ++state.req });
}

function visibleText(term) {
  const buf = term.buffer.active;
  const lines = [];
  for (let i = 0; i < term.rows; i++) {
    const line = buf.getLine(buf.viewportY + i);
    lines.push(line ? line.translateToString(true) : '');
  }
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines.join('\n');
}

function copyModeAction(act) {
  const pane = state.panes.get(state.copy);
  if (!pane || !state.cm) { state.copy = null; state.cm = null; renderStatus(); return; }
  const { term } = pane;
  const lines = copySource(term);
  const r = CM.copyStep(state.cm, act, { lines, rows: term.rows, top: term.buffer.active.viewportY });
  state.cm = r.m;
  if (r.effect === 'copy') {
    // v / V: the selection; otherwise a mouse selection, else the visible screen (as before).
    const sel = CM.selectionRange(r.m);
    let text;
    if (sel) { drawCopy(pane); text = term.getSelection() || CM.selectedText(lines, sel); }
    else text = term.hasSelection() ? term.getSelection() : visibleText(term);
    copyText(text);
    storeBuffer(text);
    leaveCopy();
    return;
  }
  if (r.effect === 'exit') { leaveCopy(); return; }
  drawCopy(pane);
  if (r.effect === 'prompt') { openSearchPrompt(r.dir); return; }
  if (r.m.note) flash(r.m.note);
  renderStatus();
}

// / and ? in copy mode: the pattern is typed in the prompt line; Enter searches (smart case, wraps).
function openSearchPrompt(dir) {
  const last = state.cm && state.cm.search ? state.cm.search.pattern : '';
  openLine({
    lead: dir > 0 ? '/' : '?',
    hint: `search ${dir > 0 ? 'down' : 'up'} (a capital letter makes it case-sensitive) - Enter finds${last ? ` (empty: ${last.slice(0, 40)})` : ''} - Esc cancels`,
    onEnter: (pattern) => { if (state.copy !== null) copyModeAction({ action: 'search', pattern, dir }); },
  });
}

function copyText(text) {
  if (!text) return;
  const done = () => flash(`copied ${text.length} char${text.length === 1 ? '' : 's'}`);
  const fallback = () => {
    const ta = el('textarea');
    ta.value = text;
    ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if (ok) done(); else flash('copy failed: the browser blocked the clipboard');
    focusActive(true);
  };
  if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(text).then(done, fallback);
  else fallback();
}

// Ctrl+Shift+V. Into a [PC] pane (and a synchronized window of [PC] panes only) the terminal pastes
// the text as typed input, as before. When the paste reaches a remote pane (stage 13: the pane
// itself or any pane of its synchronized window, clipboardRoute) it goes through the hub's
// send-to-pane instead: no Enter, control characters dropped, and a secret for a remote pane asks
// Send masked / Send as is / Cancel (confirmSecretSend) before anything is written. While a popup
// is open the paste goes into the popup, where the keys go.
function pasteClipboard() {
  const pane = state.popup ? state.panes.get(state.popup.pane) : activePane();
  if (!pane || !navigator.clipboard) return;
  navigator.clipboard.readText().then((t) => {
    if (!t) return;
    if (clipboardRoute(state.layout, pane.id, hostOfPane) === 'local') { pane.term.paste(t); return; }
    if (t.length > SEND_MAX) { flash(`paste into a remote pane: at most ${SEND_MAX} characters (the clipboard has ${t.length})`); return; }
    const req = ++state.req;
    state.clipReq = req;
    state.sendPending = { t: 'send-to-pane', pane: pane.id, text: t, execute: false, req };
    send(state.sendPending);
  }, () => flash('paste blocked by the browser'));
}

// ---------------------------------------------------------------- overlays

function showSheet(nodes, cls = '') {
  if (state.tree && cls !== 'tree') stopTree(); // another sheet replaces the tree
  if (cls !== 'buffers') state.chooser = null; // or the buffer list
  if (cls !== 'finder') state.finder = null;   // or the find-window matches
  hidePaneNumbers();
  $('sheet').className = cls ? `sheet ${cls}` : 'sheet';
  $('sheet').replaceChildren(...nodes);
  $('overlay').hidden = false;
}

function hideSheet() {
  if (state.tree) stopTree();
  state.chooser = null;
  state.finder = null;
  $('overlay').hidden = true;
  focusActive(true);
}

// ---------------------------------------------------------------- display-popup (stage 11)
// The hub holds at most one popup and sends it to every page (hello.popup, then 'popup'). Its pane
// is an ordinary pane (same output frames, same snapshot) whose card sits in #popup-box instead of
// the stage. Keys go to it while it is open; prefix Esc, x or P closes it (popupCommand in keys.js).

function setPopup(p) {
  const old = state.popup;
  state.popup = p && Number.isInteger(p.pane) ? { pane: p.pane, w: p.w, h: p.h, closeOnExit: p.closeOnExit === true } : null;
  if (old && (!state.popup || old.pane !== state.popup.pane)) {
    const o = state.panes.get(old.pane);
    if (o) { o.slot.classList.add('off'); $('cards').append(o.slot); } // normally closed already
  }
  if (!state.popup) {
    $('popup').hidden = true;
    $('popup-box').replaceChildren();
    state.focused = null;
    focusActive(true); // back to the pane that had the keys before
    renderStatus();
    return;
  }
  if (state.copy !== null) leaveCopy();
  if (state.searching !== null) closeSearch();
  mountPopup();
}

function mountPopup() {
  const p = state.popup;
  const pane = p && state.panes.get(p.pane);
  if (!pane) return;
  const r = popupRect(p.w, p.h);
  const box = $('popup-box');
  Object.assign(box.style, { left: `${r.left}%`, top: `${r.top}%`, width: `${r.width}%`, height: `${r.height}%` });
  if (pane.slot.parentElement !== box) box.replaceChildren(pane.slot);
  pane.slot.classList.remove('off');
  pane.slot.removeAttribute('style');
  pane.card.classList.add('active');
  $('popup').hidden = false;
  state.focused = null;
  focusActive(true);
  scheduleFit();
  renderStatus();
}

function closePopup() {
  if (state.popup) send({ t: 'close', pane: state.popup.pane });
}

// ---------------------------------------------------------------- paste buffers (stage 11)
// The hub keeps them (memory only); this page knows names, sizes and a masked first line.

// Ctrl+B ] (newest) or choose-buffer's Enter (by name). The hub writes the text; a remote pane
// with a secret in the buffer answers warn: 'secret' and confirmSecretSend asks first.
function pasteBuffer(paneId, name) {
  if (paneId === null || paneId === undefined || !state.panes.get(paneId)) { flash('no pane to paste into'); return; }
  if (!state.buffers.length) { flash('no paste buffers (copy something in copy mode first: prefix [, v, y)'); return; }
  if (state.copy === paneId) leaveCopy();
  state.sendPending = { t: 'buffer-paste', pane: paneId, ...(name ? { name } : {}), req: ++state.req };
  send(state.sendPending);
}

function openBuffers() {
  const pane = activePane();
  const list = el('div', 'buf-list');
  list.setAttribute('role', 'listbox');
  const foot = el('div', 'tree-foot', BUFFER_HELP);
  const note = el('p', '', pane ? `Enter pastes into pane ${pane.id} [${tagOf(pane.info.host)}] ${pane.info.title} (no Enter is pressed). Previews are masked.` : 'No pane open to paste into.');
  showSheet([el('h2', '', 'choose-buffer'), note, list, foot], 'buffers');
  const first = state.buffers[0];
  state.chooser = { target: pane ? pane.id : null, sel: first ? first.name : null, index: 0, view: { list, foot } };
  drawBuffers();
}

function drawBuffers() {
  const c = state.chooser;
  if (!c) return;
  ({ name: c.sel, index: c.index } = keepBufferSel(state.buffers, c.sel, c.index));
  c.view.list.replaceChildren(...state.buffers.map((b) => {
    const row = el('button', `buf-row${b.name === c.sel ? ' sel' : ''}`);
    row.type = 'button';
    row.append(el('span', 'bname', b.name), el('span', 'bmeta', `${b.size} B, ${b.lines} line${b.lines === 1 ? '' : 's'}`), el('span', 'bprev', b.preview || '(blank)'));
    row.addEventListener('click', () => { c.sel = b.name; drawBuffers(); });
    row.addEventListener('dblclick', () => { c.sel = b.name; bufferAction({ action: 'paste' }); });
    return row;
  }));
  if (!state.buffers.length) c.view.list.append(el('p', 'muted', 'no paste buffers yet: copy something in copy mode (prefix [, v, y)'));
  const on = c.view.list.querySelector('.sel');
  if (on) on.scrollIntoView({ block: 'nearest' });
}

function bufferAction(act) {
  const c = state.chooser;
  if (!c) return;
  const n = state.buffers.length;
  switch (act.action) {
    case 'move': if (n) { c.index = Math.max(0, Math.min(n - 1, c.index + act.n)); c.sel = state.buffers[c.index].name; } break;
    case 'edge': if (n) { c.index = act.n === 1 ? n - 1 : 0; c.sel = state.buffers[c.index].name; } break;
    case 'paste': {
      if (!c.sel) return;
      const { target, sel } = c;
      hideSheet();
      pasteBuffer(target, sel);
      return;
    }
    case 'delete': if (c.sel) send({ t: 'cmd', argv: ['delete-buffer', '-b', c.sel], req: ++state.req }); return;
    case 'exit': hideSheet(); return;
    default: return;
  }
  drawBuffers();
}

// ---------------------------------------------------------------- display-panes (stage 13)
// Ctrl+B q (or the display-panes command): a large number on every pane of the current window, its
// index from 0; a digit jumps to that pane, any other key or display-panes-time closes them.

function showPaneNumbers(duration) {
  hidePaneNumbers();
  const win = currentWin();
  if (!win) { flash('no window open'); return; }
  const opt = Number(state.options['display-panes-time']);
  const want = Number.isInteger(duration) ? duration : Number.isInteger(opt) ? opt : DISPLAY_PANES_MS;
  const ms = Math.min(Math.max(want, DISPLAY_PANES_MIN), DISPLAY_PANES_MAX);
  const shown = new Set(stageRects(win).panes.map((r) => r.pane)); // a zoomed window shows one
  const marks = [];
  L.leaves(win.root).forEach((id, i) => {
    const pane = state.panes.get(id);
    if (!pane || !shown.has(id)) return;
    const mark = el('div', `pane-num${id === win.active ? ' active' : ''}`);
    mark.append(el('span', 'big', String(i)), el('span', 'small', `%${id} [${tagOf(pane.info.host)}]`));
    pane.body.append(mark);
    marks.push(mark);
  });
  state.numbers = { win: win.id, marks, timer: setTimeout(hidePaneNumbers, ms) };
}

function hidePaneNumbers() {
  const n = state.numbers;
  if (!n) return;
  clearTimeout(n.timer);
  for (const m of n.marks) m.remove();
  state.numbers = null;
}

// A key while the numbers show (displayPanesKey in keys.js).
function paneNumberKey(ev) {
  const act = displayPanesKey(ev);
  if (act.action === 'ignore') return;
  consume(ev);
  const win = L.findWindow(state.layout, state.numbers.win);
  hidePaneNumbers();
  if (act.action !== 'select') return;
  const id = paneAtIndex(win, act.index);
  if (id === null) { flash(`no pane ${act.index} in this window`); return; }
  selectPane(id);
}

// ---------------------------------------------------------------- find-window (stage 13)
// Ctrl+B f asks for a pattern; the hub searches window names, pane titles and the panes' masked
// screens (find-window) and answers with masked matches. j / k move, Enter goes there, q / Esc leave.

function openFindPrompt() {
  openLine({
    lead: 'find',
    hint: 'find-window: a window name, pane title or screen text (masked; * and ? are wildcards) - Enter searches - Esc cancels',
    onEnter: (pattern) => {
      if (!pattern.trim()) return;
      const req = ++state.req;
      state.cmdReq.set(req, 'find-window');
      send({ t: 'cmd', argv: ['find-window', '--', pattern], req }); // argv: the pattern needs no quoting
    },
  });
}

function openFinder(matches, line) {
  if (!matches.length) { flash('find-window: no match'); return; }
  const list = el('div', 'buf-list');
  list.setAttribute('role', 'listbox');
  const foot = el('div', 'tree-foot', FIND_HELP);
  const note = el('p', '', `${matches.length} match${matches.length === 1 ? '' : 'es'}${matches.length >= 200 ? ' (the first 200)' : ''}. Screen text is masked by the hub.`);
  showSheet([el('h2', '', line && line !== 'find-window' ? `:${line}` : 'find-window'), note, list, foot], 'finder');
  state.finder = { matches, index: 0, view: { list } };
  drawFinder();
}

function drawFinder() {
  const f = state.finder;
  if (!f) return;
  f.view.list.replaceChildren(...f.matches.map((m, i) => {
    const row = el('button', `buf-row${i === f.index ? ' sel' : ''}`);
    row.type = 'button';
    const p = state.panes.get(m.pane);
    row.append(el('span', 'fwhere', `${m.index}: %${m.pane}`), p ? hostBadge(p.info.host) : el('span', 'host c-unknown', '-'),
      el('span', 'fkind', m.kind), el('span', 'bprev', m.text || '(blank)'));
    row.addEventListener('click', () => { f.index = i; drawFinder(); });
    row.addEventListener('dblclick', () => { f.index = i; finderAction({ action: 'jump' }); });
    return row;
  }));
  const on = f.view.list.querySelector('.sel');
  if (on) on.scrollIntoView({ block: 'nearest' });
}

function finderAction(act) {
  const f = state.finder;
  if (!f) return;
  const n = f.matches.length;
  switch (act.action) {
    case 'move': f.index = Math.max(0, Math.min(n - 1, f.index + act.n)); break;
    case 'edge': f.index = act.n === 1 ? n - 1 : 0; break;
    case 'jump': {
      const next = findJump(state.layout, f.matches[f.index]);
      hideSheet();
      if (!next) { flash('that window is gone'); return; }
      commitLayout(next);
      focusActive(true);
      return;
    }
    case 'exit': hideSheet(); return;
    default: return;
  }
  drawFinder();
}

// ---------------------------------------------------------------- choose-tree (stage 11)
// Ctrl+B s / w, or the choose-tree command: every workspace -> window -> pane, keyboard and mouse,
// with a live preview of the selected pane. The preview text comes masked from the hub (`preview`);
// the tree itself is built from the shared layout by tree.js.

function openTree(mode = 's') {
  if (state.tree) stopTree();
  const init = T.initialTree(state.layout, mode);
  const list = el('div', 'tree-list');
  list.setAttribute('role', 'tree');
  const phead = el('div', 'tree-phead');
  const pre = el('pre', 'tree-pre');
  const preview = el('div', 'tree-preview');
  preview.append(phead, pre);
  const body = el('div', 'tree-body');
  body.append(list, preview);
  const foot = el('div', 'tree-foot');
  state.tree = {
    mode, expanded: init.expanded, sel: init.sel, rows: [], note: '',
    previewPane: null, previewReq: null, preview: null, debounce: 0, timer: 0,
    view: { list, phead, pre, foot },
  };
  showSheet([el('h2', '', mode === 'w' ? 'choose-tree (windows)' : 'choose-tree'), body, foot], 'tree');
  drawTree();
  state.tree.timer = setInterval(() => { if (document.visibilityState === 'visible') requestPreview(); }, TREE_POLL_MS);
}

function stopTree() {
  const t = state.tree;
  if (!t) return;
  clearInterval(t.timer);
  clearTimeout(t.debounce);
  state.tree = null;
  if (state.ask) { state.ask = null; renderStatus(); } // an unanswered x question goes with the tree
}

const selectedRow = () => (state.tree ? state.tree.rows.find((r) => r.key === state.tree.sel) || null : null);

// Rebuilds the rows (after a key, a click or a layout / pane update) and redraws the list.
function drawTree() {
  const t = state.tree;
  if (!t) return;
  const prev = t.rows;
  t.rows = T.buildTree({
    layout: state.layout, workspaces: state.catalog.workspaces, base: baseIndex(), expanded: t.expanded,
    pane: (id) => { const p = state.panes.get(id); return p ? p.info : null; },
  });
  t.sel = T.keepSel(t.rows, t.sel, prev);
  t.view.list.replaceChildren(...t.rows.map((row) => {
    const b = el('button', `tree-row d${row.depth}${row.current ? ' current' : ''}`);
    b.type = 'button';
    b.dataset.key = row.key;
    b.title = T.rowText(row, tagOf);
    const caret = el('span', 'caret', row.expandable ? (row.expanded ? '-' : '+') : '');
    caret.addEventListener('click', (ev) => { ev.stopPropagation(); t.sel = row.key; treeAction({ action: row.expanded ? 'collapse' : 'expand' }); });
    b.append(caret);
    if (row.kind === 'workspace') {
      b.append(el('span', 'tname', row.ws), el('span', `ws-type ${row.type}`, row.type), el('span', 'tmeta', `${row.windows} window${row.windows === 1 ? '' : 's'}`));
    } else if (row.kind === 'window') {
      b.append(el('span', 'idx', String(row.index)), el('span', 'tname', `${row.label}${row.current ? '*' : ''}${row.zoom ? 'Z' : ''}`),
        el('span', 'tmeta', `${row.panes} pane${row.panes === 1 ? '' : 's'}`));
    } else {
      b.append(hostBadge(row.host), el('span', dotClass({ host: row.host, state: row.state })), el('span', 'tname', row.title),
        el('span', 'tmeta', `%${row.pane}${row.active ? ' active' : ''}`));
    }
    // A click only moves the mark (no rebuild), so the second click of a double click hits the same row.
    b.addEventListener('click', () => { t.sel = row.key; t.note = ''; markTreeSel(); });
    b.addEventListener('dblclick', () => { t.sel = row.key; treeAction({ action: 'jump' }); });
    return b;
  }));
  if (!t.rows.length) t.view.list.append(el('p', 'muted', 'nothing open'));
  markTreeSel();
}

// Marks the selected row, keeps it in view and points the preview at its pane.
function markTreeSel() {
  const t = state.tree;
  if (!t) return;
  for (const b of t.view.list.children) {
    const on = b.dataset.key === t.sel;
    b.classList.toggle('sel', on);
    if (on) b.scrollIntoView({ block: 'nearest' });
  }
  drawTreeFoot();
  const pane = T.previewPaneOf(state.layout, selectedRow());
  if (pane !== t.previewPane) {
    t.previewPane = pane;
    t.preview = null;
    t.previewReq = null;
    drawPreview();
    clearTimeout(t.debounce);
    if (pane !== null) t.debounce = setTimeout(requestPreview, TREE_DEBOUNCE_MS);
  }
}

function drawTreeFoot() {
  const t = state.tree;
  if (!t) return;
  if (state.ask) { t.view.foot.className = 'tree-foot ask'; t.view.foot.textContent = state.ask.text; return; }
  t.view.foot.className = 'tree-foot';
  t.view.foot.textContent = t.note || TREE_HELP;
}

function drawPreview() {
  const t = state.tree;
  if (!t) return;
  const p = t.previewPane === null ? null : state.panes.get(t.previewPane);
  if (!p) {
    t.view.phead.textContent = 'no pane to preview';
    t.view.pre.textContent = '';
    return;
  }
  const r = t.preview;
  t.view.phead.textContent = `%${p.id} [${tagOf(p.info.host)}] ${p.info.title}${r && r.ok ? ` - ${r.cols}x${r.rows}` : ''} - masked`;
  t.view.pre.classList.toggle('bad', Boolean(r && r.ok === false));
  t.view.pre.textContent = !r ? 'loading...' : r.ok ? (r.text || '(empty screen)') : r.error;
}

function requestPreview() {
  const t = state.tree;
  if (!t || t.previewPane === null) return;
  const req = ++state.req;
  t.previewReq = req;
  send({ t: 'preview', pane: t.previewPane, req });
}

function treeAction(act) {
  const t = state.tree;
  if (!t) return;
  const row = selectedRow();
  t.note = '';
  switch (act.action) {
    case 'move': t.sel = T.moveSel(t.rows, t.sel, act.n); break;
    case 'edge': t.sel = T.edgeSel(t.rows, act.n === 1); break;
    case 'collapse': ({ expanded: t.expanded, sel: t.sel } = T.collapse(t.rows, t.expanded, t.sel)); break;
    case 'expand': ({ expanded: t.expanded, sel: t.sel } = T.expand(t.rows, t.expanded, t.sel)); break;
    case 'jump': {
      const next = T.jumpLayout(state.layout, row);
      if (!next) { t.note = row && row.kind === 'workspace' ? `${row.ws} has no window` : 'nothing to show'; break; }
      hideSheet();
      commitLayout(next);
      focusActive(true);
      return;
    }
    case 'close': {
      const ids = T.closeList(state.layout, row);
      if (!ids.length) { t.note = 'x closes a pane or a window'; break; }
      const close = () => { for (const id of ids) send({ t: 'close', pane: id }); };
      if (row.kind === 'pane') {
        const p = state.panes.get(row.pane);
        if (p && p.info.state === 'exited') { close(); break; }
        ask(`close pane ${row.pane} (${row.title})? y/n`, close);
      } else {
        ask(`close window ${row.index} (${ids.length} pane${ids.length === 1 ? '' : 's'})? y/n`, close);
      }
      break;
    }
    case 'exit': hideSheet(); return;
    default: return;
  }
  drawTree();
}

function showHelp() {
  const table = el('table');
  for (const [k, what] of KEY_HELP) {
    const tr = el('tr');
    tr.append(el('td', '', k), el('td', '', what));
    table.append(tr);
  }
  const p = el('p');
  p.append('Prefix: ', el('kbd', '', 'Ctrl'), ' + ', el('kbd', '', 'B'), ', then one key. A mouse selection is copied at once.');
  const direct = el('table');
  for (const [k, what] of DIRECT_HELP) {
    const tr = el('tr');
    tr.append(el('td', '', k), el('td', '', what));
    direct.append(tr);
  }
  const copy = el('table');
  for (const [k, what] of COPY_KEY_HELP) {
    const tr = el('tr');
    tr.append(el('td', '', k), el('td', '', what));
    copy.append(tr);
  }
  const close = el('button', 'primary', 'Close');
  close.addEventListener('click', hideSheet);
  const actions = el('div', 'actions');
  actions.append(close);
  showSheet([el('h2', '', 'keys'), p, table, el('p', '', 'Without the prefix:'), direct, el('p', '', 'In copy mode (prefix [):'), copy, actions], 'help');
}

// Send-to-pane sheet (stage 9): the source pane's selection (or typed text) to another open pane.
// Execute starts unchecked: then no Enter is added and line breaks cannot run anything.
function openSendSheet(fromId) {
  const from = state.panes.get(fromId);
  const targets = [...state.panes.values()].filter((p) => p.id !== fromId && p.info.state !== 'exited');
  if (!targets.length) { flash('no other open pane to send to'); return; }
  const sel = el('select');
  sel.id = 'send-target';
  for (const p of targets) {
    const o = el('option', '', `pane ${p.id} [${tagOf(p.info.host)}] ${p.info.title} - ${p.info.workspace}`);
    o.value = String(p.id);
    sel.append(o);
  }
  const otherHost = targets.find((p) => from && p.info.host !== from.info.host);
  sel.value = String(targets.some((p) => p.id === state.sendLast) ? state.sendLast : (otherHost || targets[0]).id);
  const text = el('textarea');
  text.id = 'send-text';
  text.spellcheck = false;
  text.maxLength = 16384;
  text.placeholder = 'text to send';
  text.value = from && from.term.hasSelection() ? from.term.getSelection() : '';
  const exec = el('input');
  exec.type = 'checkbox';
  exec.id = 'send-exec';
  exec.checked = false;
  const lab = el('label');
  lab.append(exec, 'Execute (press Enter after the text)');
  const note = el('p', '', 'Without Execute the text waits at the prompt. A remote target ([MAC], [VPS], ...) is checked for secrets first.');
  const go = el('button', 'primary', 'Send');
  go.type = 'button';
  go.addEventListener('click', () => {
    if (!text.value) { flash('nothing to send'); return; }
    const pane = Number(sel.value);
    state.sendLast = pane;
    state.sendPending = { t: 'send-to-pane', pane, text: text.value, execute: exec.checked };
    send(state.sendPending);
    hideSheet();
  });
  const cancel = el('button', '', 'Cancel');
  cancel.type = 'button';
  cancel.addEventListener('click', hideSheet);
  const actions = el('div', 'actions');
  actions.append(go, cancel);
  const box = el('div', 'send-sheet');
  box.append(sel, text, lab, note);
  showSheet([el('h2', '', `send from pane ${fromId}`), box, actions]);
  (text.value ? sel : text).focus();
}

// The hub found a secret in text bound for a remote pane ([MAC], [VM], [VPS], ...; send-to-pane,
// or a paste buffer): ask
// before anything leaves the PC, then send the same message again with the chosen mode.
function confirmSecretSend(msg) {
  const p = state.sendPending;
  if (!p || p.pane !== msg.pane) return;
  // A buffer paste is pinned to the buffer the hub checked, even if a newer one arrives meanwhile.
  const again = (mode) => { send({ ...p, ...(p.t === 'buffer-paste' && msg.buffer ? { name: msg.buffer } : {}), mode }); hideSheet(); };
  const masked = el('button', 'primary', 'Send masked');
  masked.type = 'button';
  masked.addEventListener('click', () => again('masked'));
  const raw = el('button', '', 'Send as is');
  raw.type = 'button';
  raw.addEventListener('click', () => again('raw'));
  const cancel = el('button', '', 'Cancel');
  cancel.type = 'button';
  cancel.addEventListener('click', () => { state.sendPending = null; hideSheet(); });
  const actions = el('div', 'actions');
  actions.append(masked, raw, cancel);
  // The remote panes the secret would reach, with their real host labels (stage 12: `remote`
  // [{ pane, label }]; an older hub sends only `mac` ids). A synchronized window (stage 11) names
  // each of them.
  const remote = Array.isArray(msg.remote)
    ? msg.remote.filter((r) => r && Number.isInteger(r.pane) && typeof r.label === 'string')
    : (Array.isArray(msg.mac) ? msg.mac.filter(Number.isInteger) : []).map((pane) => ({ pane, label: 'MAC' }));
  const label = typeof msg.label === 'string' ? msg.label : (remote[0] && remote[0].label) || 'MAC';
  const where = msg.synced > 1
    ? `pane ${msg.pane} and the other panes of its synchronized window (${msg.synced} panes; remote: ${remote.map((r) => `[${r.label}] pane ${r.pane}`).join(', ') || '-'})`
    : `pane ${msg.pane} [${label}]`;
  const labels = [...new Set(remote.map((r) => `[${r.label}]`))].join(' ') || '[remote]';
  showSheet([el('h2', '', 'secret in the text'),
    el('p', 'warn', `${p.t === 'buffer-paste' ? `Paste buffer ${msg.buffer || ''}` : p.req !== undefined && p.req === state.clipReq ? 'The clipboard text' : 'The text'} for ${where} holds something redact.js masks (a token, key or secret header).`),
    el('p', '', `Secrets stay on the PC by default. "Send masked" replaces them with ****${msg.synced > 1 ? ` in the ${labels} panes; [PC] panes get the text as is` : ''}.`), actions]);
  masked.focus();
}

function detach() {
  state.detached = true;
  if (state.copy !== null) leaveCopy();
  if (state.searching !== null) closeSearch();
  if (state.ws) state.ws.close(1000, 'detached');
  const again = el('button', 'primary', 'Reattach');
  again.addEventListener('click', reattach);
  const actions = el('div', 'actions');
  actions.append(again);
  const p2 = el('p');
  p2.append('Press ', el('kbd', '', 'Enter'), ' or the button to attach again.');
  showSheet([el('h2', '', '[detached]'), el('p', '', 'This page left the qmux session. Every pane keeps running in the hub.'), p2, actions]);
  $('link').textContent = 'detached';
  $('clients').textContent = '-';
}

function reattach() {
  if (!state.detached) return;
  state.detached = false;
  $('overlay').hidden = true;
  state.retry = 0;
  connect();
}

// ---------------------------------------------------------------- keys

function command(r) {
  if (r.cmd === 'prefix' || r.cmd === 'wait') { renderStatus(); return; }
  renderStatus();
  if (state.popup) {
    // Stage 11: a popup is open. Esc, x and P close it; most other prefix keys would act on the
    // window behind it, so they wait until it is closed.
    const how = popupCommand(r);
    if (how === 'close') { closePopup(); return; }
    if (how === 'blocked') { flash('a popup is open: prefix Esc closes it first'); return; }
  }
  const win = currentWin();
  const active = state.popup ? state.popup.pane : win ? win.active : null; // send-prefix goes into the popup
  switch (r.cmd) {
    case 'close-popup': break; // prefix Esc without a popup: nothing to close
    case 'send-prefix': if (active !== null) send({ t: 'input', pane: active, data: r.data }); break;
    case 'split-row': case 'split-col':
      if (active !== null) splitFrom(active, r.cmd === 'split-row' ? 'row' : 'col'); else newWindow();
      break;
    case 'select-left': case 'select-right': case 'select-up': case 'select-down': {
      if (!win) break;
      const n = L.neighbor(state.layout, win.id, active, r.cmd.slice(7));
      if (n !== null) selectPane(n);
      break;
    }
    case 'next-pane': {
      if (!win) break;
      const ids = L.leaves(win.root);
      if (ids.length > 1) selectPane(ids[(ids.indexOf(active) + 1) % ids.length]);
      break;
    }
    case 'zoom':
      // The same toggle as resize-pane -Z on the hub (layout.js zoomPane, stage 13).
      if (!win) break;
      // A pane's zoom button names its pane (r.pane); the key zooms the active one.
      if (L.leaves(win.root).length < 2) { flash(L.ZOOM_ONE); break; }
      commitLayout(L.zoomPane(state.layout, Number.isInteger(r.pane) && L.windowOfPane(state.layout, r.pane) ? r.pane : active));
      focusActive(true);
      break;
    case 'kill-pane': if (active !== null) askClose(active); break;
    case 'kill-window': askKillWindow(win); break;      // stage 14: Ctrl+B &
    case 'rename-window': openRename(win); break;       // stage 14: Ctrl+B ,
    case 'new-window': newWindow(win ? win.workspace : undefined); break;
    case 'next-window': commitLayout(L.cycleWindow(state.layout, 1)); focusActive(true); break;
    case 'prev-window': commitLayout(L.cycleWindow(state.layout, -1)); focusActive(true); break;
    case 'run': runCommand(r.line); break;          // a default or bind-key key: the hub runs it
    case 'command-prompt': openPrompt(); break;
    case 'choose-tree-s': openTree('s'); break;
    case 'choose-tree-w': openTree('w'); break;
    case 'select-window': {
      const w = state.layout.windows[r.index - baseIndex()];
      if (w) { commitLayout(L.selectWindow(state.layout, w.id)); focusActive(true); } else flash(`no window ${r.index}`);
      break;
    }
    case 'detach': detach(); break;
    case 'search': if (active !== null) openSearch(active); break;
    case 'copy-mode': if (active !== null) enterCopy(active); break;
    case 'paste-buffer': pasteBuffer(active); break;
    case 'choose-buffer': openBuffers(); break;
    case 'display-panes': showPaneNumbers(); break;
    case 'find-window': openFindPrompt(); break;
    case 'help': showHelp(); break;
    default: break; // cancel
  }
}

// ---------------------------------------------------------------- Ctrl+B : command prompt (stage 10)
// The line goes to the hub, which runs it with the same engine as the qmux CLI and qmux.conf.

function runCommand(line) {
  const req = ++state.req;
  state.cmdReq.set(req, line);
  send({ t: 'cmd', line, req });
}

// A command as words (no quoting to get wrong, e.g. a window name with quotes or blanks).
function runArgv(argv) {
  const req = ++state.req;
  state.cmdReq.set(req, argv.join(' '));
  send({ t: 'cmd', argv, req });
}

// Ctrl+B , and a double-click in the sidebar (stage 14): the prompt line, pre-filled with the
// window's name, then rename-window on the hub. An empty name follows the active pane's title again.
function openRename(win) {
  if (!win) { flash('no window open'); return; }
  const id = win.id;
  const index = state.layout.windows.findIndex((w) => w.id === id) + baseIndex();
  openLine({
    lead: '(rename-window)', value: win.name || '', label: 'window name',
    hint: `window ${index}: Enter renames - an empty name follows the pane title - Esc cancels`,
    onEnter: (name) => {
      if (!L.findWindow(state.layout, id)) { flash(`window ${index} is closed`); return; }
      runArgv(['rename-window', '-t', `@${id}`, name.trim()]);
    },
  });
}

// Ctrl+B & (stage 14): y/n first, like x for a pane; then kill-window on the hub.
function askKillWindow(win) {
  if (!win) { flash('no window open'); return; }
  const id = win.id;
  const index = state.layout.windows.findIndex((w) => w.id === id) + baseIndex();
  const n = L.leaves(win.root).length;
  ask(`close window ${index} (${windowLabel(win, titleOf)}) and its ${n} pane${n === 1 ? '' : 's'}? y/n`, () => {
    if (L.findWindow(state.layout, id)) runArgv(['kill-window', '-t', `@${id}`]);
  });
}

function loadHistory() {
  try { const h = JSON.parse(localStorage.getItem(HIST_KEY) || '[]'); return Array.isArray(h) ? h.filter((x) => typeof x === 'string' && keepInHistory(x)).slice(-HIST_MAX) : []; } catch { return []; }
}

function saveHistory(line) {
  const h = loadHistory().filter((x) => x !== line);
  h.push(line);
  localStorage.setItem(HIST_KEY, JSON.stringify(h.slice(-HIST_MAX)));
}

// Tab: completes the word under the cursor (a command name first, then layout or option names).
// Several matches: their longest common start, and the list in the hint.
function completeWord(value) {
  const words = value.split(/\s+/);
  const last = words[words.length - 1];
  const pool = words.length === 1 ? state.commands : (COMPLETE_ARGS[words[0]] || []);
  const hits = [...new Set(pool.filter((w) => w.startsWith(last)))].sort();
  if (!hits.length) return { value, hint: 'no match' };
  let common = hits[0];
  for (const h of hits) while (!h.startsWith(common)) common = common.slice(0, -1);
  const done = hits.length === 1 ? `${hits[0]} ` : common;
  return { value: words.slice(0, -1).concat(done).join(' '), hint: hits.length > 1 ? hits.slice(0, 12).join('  ') + (hits.length > 12 ? '  ...' : '') : '' };
}

function openPrompt() {
  openLine({
    lead: ':', history: true, complete: true,
    hint: 'Tab completes - Up/Down history - Enter runs - Esc cancels',
    // set-buffer lines carry buffer data: they run, but never land in localStorage.
    onEnter: (line) => { if (!line) return; if (keepInHistory(line)) saveHistory(line); runCommand(line); },
  });
}

// The prompt line above the status bar: Ctrl+B : (lead ':'), copy mode's / and ? searches and
// (stage 14) Ctrl+B , with the window name already in the field (value, selected).
function openLine({ lead, hint: hintText, history = false, complete = false, value = '', label, onEnter }) {
  if (state.promptOpen) return;
  state.promptOpen = true;
  const box = $('prompt');
  const input = $('prompt-input');
  const hint = $('prompt-hint');
  box.querySelector('.prompt-colon').textContent = lead;
  input.setAttribute('aria-label', label || (lead === ':' ? 'qmux command' : 'search'));
  const hist = history ? loadHistory() : [];
  let pos = hist.length;
  let draft = '';
  input.value = value;
  hint.textContent = hintText;
  box.hidden = false;
  input.focus();
  if (value) input.select();
  const close = () => {
    state.promptOpen = false;
    box.hidden = true;
    input.onkeydown = null;
    focusActive(true);
  };
  input.onkeydown = (ev) => {
    if (ev.isComposing) return;
    if (ev.key === 'Escape') { ev.preventDefault(); close(); renderStatus(); return; }
    if (ev.key === 'Enter') {
      ev.preventDefault();
      const line = lead === ':' ? input.value.trim() : input.value; // a search may start with a blank
      close();
      onEnter(line);
      return;
    }
    if (ev.key === 'Tab') {
      ev.preventDefault();
      if (!complete) return;
      const r = completeWord(input.value);
      input.value = r.value;
      hint.textContent = r.hint;
      return;
    }
    if (ev.key === 'ArrowUp' || ev.key === 'ArrowDown') {
      ev.preventDefault();
      if (!history) return;
      if (pos === hist.length) draft = input.value;
      pos = Math.min(Math.max(pos + (ev.key === 'ArrowUp' ? -1 : 1), 0), hist.length);
      input.value = pos === hist.length ? draft : hist[pos];
      input.setSelectionRange(input.value.length, input.value.length);
    }
  };
  input.onblur = () => { if (state.promptOpen) setTimeout(() => { if (state.promptOpen && document.activeElement !== input) close(); }, 0); };
}

// Short answers go to the status bar; anything with more than one line to a scrollable sheet.
function showCommandResult(msg) {
  const line = state.cmdReq.get(msg.req);
  state.cmdReq.delete(msg.req);
  // choose-tree from the prompt or a bound key: open the overlay instead of printing the tree.
  if (msg.ok && msg.action === 'choose-tree') { openTree(msg.mode === 'w' ? 'w' : 's'); return; }
  if (msg.ok && msg.action === 'choose-buffer') { openBuffers(); return; }
  // Stage 13: display-panes shows the numbers; find-window opens the sheet of masked matches.
  if (msg.ok && msg.action === 'display-panes') { showPaneNumbers(msg.duration); return; }
  if (msg.ok && msg.action === 'find-window') { openFinder(Array.isArray(msg.matches) ? msg.matches : [], line); return; }
  const text = msg.ok ? msg.output : msg.error;
  if (!text) { if (!msg.ok) flash('command failed'); return; }
  if (!text.includes('\n') && text.length <= 160) { flash(msg.ok ? text : `error: ${text}`); return; }
  const pre = el('pre', `cmd-out${msg.ok ? '' : ' bad'}`, text);
  const close = el('button', 'primary', 'Close');
  close.type = 'button';
  close.addEventListener('click', hideSheet);
  const actions = el('div', 'actions');
  actions.append(close);
  showSheet([el('h2', '', `:${line || ''}`), pre, actions]);
}

// set-option / bind-key from any client, or qmux.conf.
function applyOptions(msg) {
  const before = state.options.prefix;
  state.options = { ...state.options, ...(msg.options || {}) };
  if (state.options.prefix && state.options.prefix !== before) {
    try { state.prefix = new PrefixHandler(state.options.prefix, msg.bindings || {}); } catch { /* keep the old prefix */ }
  }
  state.prefix.setBindings(msg.bindings || {});
  applyTheme();
  applyFontSize();
  render();
}

// Ctrl+Shift+S: the hub saves the active pane as plain, redacted text and answers with 'captured'.
function capturePane() {
  const pane = activePane();
  if (!pane) { flash('no pane to capture'); return; }
  flash(`capturing pane ${pane.id}...`);
  send({ t: 'capture', pane: pane.id });
}

function consume(ev) {
  ev.preventDefault();
  ev.stopPropagation();
}

// A y / n question (state.ask): y runs it, any other key drops it.
function answerAsk(ev) {
  if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(ev.key)) return;
  consume(ev);
  const { yes } = state.ask;
  state.ask = null;
  renderStatus();
  if (ev.key === 'y' || ev.key === 'Y') yes();
}

// One capture-phase listener sees every key before xterm.js does.
function onKeyDown(ev) {
  if (ev.isComposing) return;
  if (state.detached) {
    if (ev.key === 'Enter') { consume(ev); reattach(); }
    return;
  }
  if (state.promptOpen) return; // the : prompt's own field takes every key
  if (state.numbers) { paneNumberKey(ev); return; } // display-panes: a digit jumps, any other key closes
  if (state.finder && !$('overlay').hidden) {
    // find-window's sheet takes every key.
    const act = findKey(ev);
    if (act.action !== 'ignore' || !['Shift', 'Control', 'Alt', 'Meta'].includes(ev.key)) consume(ev);
    if (act.action !== 'ignore') finderAction(act);
    return;
  }
  if (state.tree) {
    // choose-tree takes every key; x asks y/n in the tree's own footer.
    if (state.ask) { answerAsk(ev); drawTreeFoot(); return; }
    const act = treeKey(ev);
    if (act.action !== 'ignore' || !['Shift', 'Control', 'Alt', 'Meta'].includes(ev.key)) consume(ev);
    if (act.action !== 'ignore') treeAction(act);
    return;
  }
  if (state.chooser && !$('overlay').hidden) {
    // choose-buffer takes every key.
    const act = bufferKey(ev);
    if (act.action !== 'ignore' || !['Shift', 'Control', 'Alt', 'Meta'].includes(ev.key)) consume(ev);
    if (act.action !== 'ignore') bufferAction(act);
    return;
  }
  if (!$('overlay').hidden) {
    // In a sheet with fields (send-to-pane) only Escape closes it; keys go to the fields.
    const inSheet = ev.target instanceof Element && ev.target.closest('#sheet') && ev.target.matches('input, textarea, select, button');
    if (ev.key === 'Escape' || (!inSheet && ['q', 'Enter'].includes(ev.key))) { consume(ev); hideSheet(); }
    return;
  }
  if (state.ask) { answerAsk(ev); return; }
  const r = state.prefix.keydown(ev);
  if (r) { consume(ev); command(r); return; }
  // Ctrl+= / Ctrl+- / Ctrl+0 with a terminal focused (stage 14.3): the font size of every pane on
  // this page. Never sent to the shell, and the browser does not zoom the page.
  const fontKey = fontSizeKey(ev);
  if (fontKey && ev.target instanceof Element && ev.target.closest('.term-host')) { consume(ev); fontSizeAction(fontKey); return; }
  const inField = ev.target instanceof HTMLInputElement || ev.target instanceof HTMLSelectElement;
  // Ctrl+Shift+S before copy mode: the browser's "save page" never runs, in any mode.
  if (isCaptureKey(ev)) { consume(ev); capturePane(); return; }
  // Ctrl+Shift+C / V before copy mode, so they work there too. An explicit copy also becomes a
  // paste buffer; a paste leaves copy mode first (a pane in copy mode takes no input).
  if (ev.ctrlKey && ev.shiftKey && !ev.altKey && !ev.metaKey && !inField) {
    if (ev.key === 'C' || ev.key === 'c') {
      consume(ev);
      const pane = state.copy !== null ? state.panes.get(state.copy) : activePane();
      if (pane && pane.term.hasSelection()) { const text = pane.term.getSelection(); copyText(text); storeBuffer(text); }
      return;
    }
    if (ev.key === 'V' || ev.key === 'v') {
      consume(ev);
      if (state.copy !== null) leaveCopy();
      pasteClipboard();
      return;
    }
  }
  if (state.copy !== null && !inField) {
    const act = copyModeKey(ev, { pending: state.cm && state.cm.pending, count: state.cm ? state.cm.count : 0 });
    if (act.action !== 'ignore' || !['Shift', 'Control', 'Alt', 'Meta'].includes(ev.key)) consume(ev);
    if (act.action !== 'ignore') copyModeAction(act);
  }
}

// ---------------------------------------------------------------- hub link

function fillProfiles(profiles, value) {
  const sel = $('profile');
  // Tagged with the host label ([PC] pwsh, [VPS] vps tmux); grouped by host past two hosts.
  const option = (o) => { const e = el('option', '', o.text); e.value = o.id; return e; };
  sel.replaceChildren(...profileGroups(profiles, state.hosts).flatMap((g) => {
    if (g.group === null) return g.options.map(option);
    const grp = el('optgroup');
    grp.label = g.group;
    grp.append(...g.options.map(option));
    return [grp];
  }));
  const saved = localStorage.getItem('qmux.profile');
  sel.value = profiles.some((p) => p.id === saved) ? saved : value;
}

// Reverse tunnel to the Mac (mac.tunnel in config.json); hidden when the hub runs none.
function showTunnel(t) {
  state.tunnel = t || null;
  renderBar();
  const seg = $('tunnel');
  seg.hidden = !t;
  if (!t) return;
  seg.className = `seg tunnel ${t.state}`;
  seg.textContent = `tunnel ${t.state}`;
  seg.title = t.lastError ? `last ssh error: ${t.lastError}` : `reverse tunnel to ${hostName('mac')}`;
}

function setPipes(list) {
  state.pipes = new Map((Array.isArray(list) ? list : []).filter((p) => p && Number.isInteger(p.pane) && typeof p.name === 'string').map((p) => [p.pane, p.name]));
}

function setAlerts(list) {
  state.alerts = new Map((Array.isArray(list) ? list : []).filter((a) => a && Number.isInteger(a.window)).map((a) => [a.window, { activity: a.activity === true, silence: a.silence === true }]));
}

function onMessage(msg) {
  switch (msg.t) {
    case 'hello': {
      for (const id of [...state.panes.keys()]) dropPane(id); // a fresh snapshot follows
      state.version = msg.version;
      state.windowsPty = msg.windowsPty || null;
      state.catalog = { profiles: msg.profiles, workspaces: msg.workspaces, defaults: msg.defaults };
      state.hosts = hostCatalog(msg.hosts); // before any badge is drawn
      state.options = { ...state.options, ...(msg.options || {}) };
      applyTheme(); // before the panes are made: they take the theme and font size from state.options
      state.commands = Array.isArray(msg.commands) ? msg.commands : [];
      setPipes(msg.pipes);
      setAlerts(msg.alerts);
      try { state.prefix = new PrefixHandler(msg.prefix || 'C-b', msg.bindings || {}); } catch { state.prefix = new PrefixHandler('C-b', msg.bindings || {}); }
      fillProfiles(msg.profiles, msg.defaults.profile);
      for (const info of msg.panes) ensurePane(info);
      const shared = L.sanitizeLayout(msg.layout, new Set(msg.panes.map((p) => p.id)));
      const adopted = adoptOrphans(shared, msg.panes);
      state.layout = adopted;
      state.focused = null;
      if (adopted !== shared) send({ t: 'layout', layout: adopted });
      $('link').textContent = `qmux ${msg.version}` + (msg.transport === 'tailscale' ? ' - tailscale' : '');
      state.targets = msg.targets || [];
      state.target = msg.target || null;
      state.status = msg.status || null;
      state.scopeLib = msg.scopeLib || null;
      state.burpWatching = false; state.burp = []; state.burpDropped = null; state.burpSel = null; state.bola = null;
      state.signals = sortSignals(msg.signals || []).slice(0, SIGNALS_MAX);
      state.signalLib = msg.signalLib || null;
      state.buffers = Array.isArray(msg.buffers) ? msg.buffers : [];
      drawBuffers();
      setPopup(msg.popup || null); // a popup opened before this page connected shows here too
      // A restarted hub numbers its entries from 1 again: the old read mark would hide them.
      if (maxSignal(state.signals) < state.signalsRead) state.signalsRead = 0;
      fillTargets();
      showTunnel(msg.tunnel);
      render();
      renderBar();
      renderDrawer();
      scheduleFit();
      drawTree();
      break;
    }
    case 'snapshot': {
      const pane = state.panes.get(msg.pane);
      if (!pane) break;
      pane.term.reset();
      pane.term.resize(msg.cols, msg.rows);
      pane.term.write(msg.data);
      break;
    }
    case 'pane': {
      const before = state.panes.get(msg.pane.id);
      const old = before ? { cols: before.info.cols, rows: before.info.rows } : null;
      const pane = ensurePane(msg.pane);
      if (old && (old.cols !== msg.pane.cols || old.rows !== msg.pane.rows)) state.sizeReq.delete(pane.id);
      applySize(pane, msg.pane.cols, msg.pane.rows);
      renderTree();
      renderStatus();
      renderBar();
      drawTree();
      break;
    }
    case 'spawned': {
      const entry = state.pending.get(msg.req);
      state.pending.delete(msg.req);
      ensurePane(msg.pane);
      if (entry) { commitLayout(placeSpawned(entry, msg.pane)); focusActive(true); }
      break;
    }
    case 'layout':
      if (state.drag) { state.queued = msg.layout; break; }
      state.layout = msg.layout;
      render();
      scheduleFit();
      drawTree();
      break;
    case 'closed':
      dropPane(msg.pane);
      if (state.popup && state.popup.pane === msg.pane) setPopup(null);
      render();
      renderBar(); // a closed remote pane changes its host's link state
      drawTree();
      break;
    case 'clear-history': {
      // clear-history (stage 14): the hub dropped this pane's scrollback; drop the page's copy the
      // same way (the visible screen stays), after every output frame that came before this
      // message. Only that pane; copy mode on it ends, since its lines are gone.
      const pane = state.panes.get(msg.pane);
      if (!pane) break;
      if (state.copy === pane.id) leaveCopy();
      pane.term.write('', () => dropScrollback(pane.term));
      break;
    }
    case 'pipes':
      // pipe-pane (stage 11): pane ids and file names only; the PIPE mark in each title bar.
      setPipes(msg.pipes);
      for (const pane of state.panes.values()) updateHead(pane);
      break;
    case 'alerts':
      // Window alerts (stage 11): # activity, ~ silence, in the sidebar and the status line.
      setAlerts(msg.alerts);
      renderTree();
      renderStatus();
      break;
    case 'popup':
      setPopup(msg.popup || null);
      if (state.popup) flash(`popup: pane ${state.popup.pane} - prefix Esc closes it${state.popup.closeOnExit ? ' (so does its exit)' : ''}`);
      break;
    case 'preview': {
      // Only the newest answer for the pane on show; a rate-limited one is asked again shortly.
      const t = state.tree;
      if (!t || msg.req !== t.previewReq || msg.pane !== t.previewPane) break;
      if (msg.limited) { clearTimeout(t.debounce); t.debounce = setTimeout(requestPreview, 200); break; }
      t.preview = msg;
      drawPreview();
      break;
    }
    case 'tunnel': showTunnel(msg.tunnel); break;
    case 'target':
      state.target = msg.target || null;
      state.targets = msg.targets || state.targets;
      state.scopeResult = null;
      state.burp = []; state.burpDropped = null; state.burpSel = null; state.bola = null; // new target, fresh feed
      fillTargets();
      renderBar();
      renderDrawer();
      break;
    case 'status': state.status = msg.status; renderBar(); break;
    case 'scope-result': state.scopeResult = msg; renderDrawer(); break;
    case 'burp':
      state.burpDown = !!msg.down;
      if (msg.dropped) state.burpDropped = msg.dropped;
      if (msg.entries && msg.entries.length) {
        state.burp.push(...msg.entries);
        if (state.burp.length > BURP_MAX) state.burp.splice(0, state.burp.length - BURP_MAX);
      }
      renderDrawer();
      break;
    case 'burp-action':
      flash(msg.ok ? (msg.action === 'evidence' ? `saved: ${msg.file}` : `${msg.action}: done`) : `${msg.action} failed: ${msg.error}`);
      break;
    case 'bola': state.bola = msg; renderDrawer(); break;
    case 'signals':
      // { reset: true, entries } replaces the board (new target, Clear); otherwise a batch of new hits.
      state.signals = msg.reset ? sortSignals(msg.entries || []).slice(0, SIGNALS_MAX) : mergeSignals(state.signals, msg.entries, SIGNALS_MAX);
      if (msg.lib) state.signalLib = msg.lib;
      renderDrawer();
      break;
    case 'captured':
      flash(msg.ok ? `saved: ${msg.file}` : `capture failed: ${msg.error}`);
      break;
    case 'shortlist':
      state.shortlist = msg;
      if (msg.ok) flash(msg.changed ? `shortlist.json synced (${msg.items} item${msg.items === 1 ? '' : 's'})` : 'shortlist.json unchanged');
      else flash(msg.missing ? 'no shortlist.json on the Mac yet' : `shortlist sync failed: ${msg.error}`);
      renderDrawer();
      break;
    case 'sent':
      if (msg.warn === 'secret') { confirmSecretSend(msg); break; }
      if (msg.ok) state.sendPending = null;
      {
        const also = msg.synced > 1 ? ` and ${msg.synced - 1} synchronized pane${msg.synced === 2 ? '' : 's'}` : '';
        const clip = msg.req !== undefined && msg.req === state.clipReq; // a Ctrl+Shift+V paste (stage 13)
        if (clip) {
          state.clipReq = null;
          if (!msg.ok) state.sendPending = null;
          flash(msg.ok ? `pasted ${msg.chars} char${msg.chars === 1 ? '' : 's'} into pane ${msg.pane}${also} (no Enter)` : `paste failed: ${msg.error}`);
        } else if (msg.buffer) flash(`pasted ${msg.buffer} (${msg.chars} char${msg.chars === 1 ? '' : 's'}) into pane ${msg.pane}${also} (no Enter)`);
        else if (!msg.ok && state.sendPending && state.sendPending.t === 'buffer-paste') { state.sendPending = null; flash(`paste failed: ${msg.error}`); }
        else flash(msg.ok ? `sent ${msg.chars} char${msg.chars === 1 ? '' : 's'} to pane ${msg.pane}${also}${msg.execute ? ' and pressed Enter' : ' (no Enter)'}` : `send failed: ${msg.error}`);
      }
      break;
    case 'buffers':
      state.buffers = Array.isArray(msg.buffers) ? msg.buffers : [];
      drawBuffers();
      break;
    case 'buffer-saved':
      // After a copy: the clipboard note first, then the buffer name.
      flash(msg.ok ? `copied - paste buffer ${msg.name} (${msg.size} B; prefix ] pastes)` : `copied; not kept as a paste buffer: ${msg.error}`);
      break;
    case 'workspaces':
      state.catalog.workspaces = msg.workspaces || [];
      render();
      drawTree();
      break;
    case 'wsresult':
      if (msg.ok) {
        flash(msg.action === 'add' ? `workspace ${msg.name} added` : `workspace ${msg.name} removed`);
        if (msg.action === 'add') toggleWorkspaceForm(false);
      } else if (msg.action === 'add' && $('ws-form-host').querySelector('.bad')) {
        $('ws-form-host').querySelector('.bad').textContent = msg.error;
      } else flash(`workspace ${msg.action} failed: ${msg.error}`);
      break;
    case 'gitstatus':
      if (msg.workspace !== state.diff.workspace) break;
      state.diff.status = msg;
      if (msg.ok && msg.repo && state.diff.sel && !msg.files.some((f) => f.file === state.diff.sel)) { state.diff.sel = null; state.diff.text = null; }
      renderDrawer();
      break;
    case 'gitdiff':
      if (msg.workspace !== state.diff.workspace || !state.diff.text) break;
      if (msg.ok === false && !msg.file) msg.file = state.diff.text.file;
      if (msg.file !== state.diff.text.file) break;
      state.diff.text = msg;
      renderDrawer();
      break;
    case 'cmd-result': showCommandResult(msg); break;
    case 'options': applyOptions(msg); break;
    case 'clients': $('clients').textContent = `${msg.n} client${msg.n === 1 ? '' : 's'}`; break;
    case 'error':
      if (msg.req !== undefined) { state.pending.delete(msg.req); state.cmdReq.delete(msg.req); }
      flash(`error: ${msg.message}`);
      break;
    default: break;
  }
}

function onOutput(buf) {
  const view = new DataView(buf);
  if (view.getUint8(0) !== 0x01) return;
  const pane = state.panes.get(view.getUint32(1));
  if (pane) pane.term.write(new Uint8Array(buf, 5));
}

function connect() {
  const ws = new WebSocket(`ws://${location.host}/ws`);
  ws.binaryType = 'arraybuffer';
  state.ws = ws;
  $('link').textContent = 'connecting';
  ws.onopen = () => { state.retry = 0; };
  ws.onmessage = (ev) => {
    if (typeof ev.data === 'string') {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      onMessage(msg);
    } else {
      onOutput(ev.data);
    }
  };
  ws.onclose = () => {
    if (state.ws !== ws) return;
    state.prefix.armed = false;
    renderStatus();
    if (state.detached) return; // the user left on purpose: no retry
    $('link').textContent = 'disconnected, retrying';
    $('clients').textContent = '-';
    setTimeout(() => { if (!state.detached && state.ws === ws) connect(); }, Math.min(10000, 500 * 2 ** state.retry++));
  };
}

function tick() {
  const d = new Date();
  $('clock').textContent = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// ---------------------------------------------------------------- start

window.addEventListener('keydown', onKeyDown, true);
new ResizeObserver(() => scheduleFit()).observe($('cards'));
// A client that comes back to the front claims the pane sizes again, like tmux's latest client.
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { scheduleFit(); renderDrawer(); } });
$('new-empty').addEventListener('click', () => newWindow());
$('drawer-toggle').addEventListener('click', () => setDrawer(!state.drawerOpen));
$('target').addEventListener('change', (ev) => send({ t: 'target', name: ev.target.value }));
$('drawer-close').addEventListener('click', () => setDrawer(false));
$('help-btn').addEventListener('click', showHelp);
$('ws-add-btn').addEventListener('click', () => toggleWorkspaceForm());
$('overlay').addEventListener('click', (ev) => { if (ev.target === $('overlay') && !state.detached) hideSheet(); });
$('profile').addEventListener('change', () => { localStorage.setItem('qmux.profile', $('profile').value); focusActive(true); });
renderDrawer();
tick();
setInterval(tick, 10000);
connect();
