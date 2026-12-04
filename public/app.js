// qmux browser client (stage 3): xterm.js panes fed by the hub.
// The hub owns every pane; this page only renders, sends keystrokes and asks for sizes.
// Authentication rides on the HttpOnly cookie set by the hub.
const { Terminal, FitAddon, Unicode11Addon } = window;
const $ = (id) => document.getElementById(id);

const THEME = {
  background: '#15110e', foreground: '#e9dfd1', cursor: '#f2a65a', cursorAccent: '#15110e',
  selectionBackground: '#f2a65a55',
  black: '#1d1814', red: '#e5674f', green: '#9fc46a', yellow: '#f2c14e',
  blue: '#6fa8dc', magenta: '#c58ad8', cyan: '#5fc1b6', white: '#d9cbb8',
  brightBlack: '#6b5d52', brightRed: '#ff8a70', brightGreen: '#b8dc85', brightYellow: '#ffd77a',
  brightBlue: '#92c1ec', brightMagenta: '#dba8ea', brightCyan: '#86dcd2', brightWhite: '#fff5e8',
};

const state = { ws: null, retry: 0, panes: new Map(), active: null, req: 0, wantFocus: new Set() };

function send(obj) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(obj));
}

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

function ensurePane(info) {
  let pane = state.panes.get(info.id);
  if (pane) { pane.info = info; return pane; }
  const el = document.createElement('div');
  el.className = 'pane';
  $('panes').appendChild(el);
  const term = new Terminal({
    cols: info.cols, rows: info.rows, scrollback: 5000, allowProposedApi: true, theme: THEME,
    fontFamily: '"Cascadia Mono", Consolas, Menlo, "SF Mono", monospace', fontSize: 14, cursorBlink: true,
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new Unicode11Addon.Unicode11Addon());
  term.unicode.activeVersion = '11';
  muteQueries(term);
  term.open(el);
  term.onData((data) => send({ t: 'input', pane: info.id, data }));
  pane = { info, term, fit, el };
  state.panes.set(info.id, pane);
  if (state.active === null) activate(info.id);
  return pane;
}

function dropPane(id) {
  const pane = state.panes.get(id);
  if (!pane) return;
  pane.term.dispose();
  pane.el.remove();
  state.panes.delete(id);
  if (state.active === id) {
    state.active = null;
    const next = [...state.panes.keys()].pop();
    if (next !== undefined) activate(next);
  }
}

function applySize(pane, cols, rows) {
  if (pane.term.cols !== cols || pane.term.rows !== rows) {
    pane.term.write('', () => pane.term.resize(cols, rows)); // in stream order, like the hub
  }
}

// Asks the hub to size the active pane to this window. The hub decides; every client follows.
function fitActive() {
  const pane = state.panes.get(state.active);
  if (!pane || pane.info.state === 'exited') return;
  const dims = pane.fit.proposeDimensions();
  if (!dims || !dims.cols || !dims.rows) return;
  if (dims.cols !== pane.info.cols || dims.rows !== pane.info.rows) {
    send({ t: 'resize', pane: pane.info.id, cols: dims.cols, rows: dims.rows });
  }
}

function activate(id) {
  state.active = id;
  for (const [pid, p] of state.panes) p.el.classList.toggle('active', pid === id);
  const pane = state.panes.get(id);
  if (pane) { pane.term.focus(); requestAnimationFrame(fitActive); }
  render();
}

function render() {
  const tabs = $('tabs');
  tabs.replaceChildren();
  for (const { info } of state.panes.values()) {
    const tab = document.createElement('button');
    tab.className = 'tab' + (info.id === state.active ? ' active' : '');
    tab.title = `${info.profile} in ${info.workspace} (${info.workspaceType})`;
    const host = document.createElement('span');
    host.className = `host ${info.host}`;
    host.textContent = info.host === 'mac' ? 'MAC' : 'PC';
    const dot = document.createElement('span');
    dot.className = `dot ${info.state}`;
    dot.title = info.state + (info.state === 'exited' ? ` (${info.exitCode})` : '');
    const title = document.createElement('span');
    title.className = 'title';
    title.textContent = info.title;
    const close = document.createElement('span');
    close.className = 'close';
    close.textContent = 'x';
    close.title = 'Close pane';
    close.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (info.state === 'exited' || confirm(`Close "${info.title}"? The process will be stopped.`)) {
        send({ t: 'close', pane: info.id });
      }
    });
    tab.append(host, dot, title, close);
    tab.addEventListener('click', () => activate(info.id));
    tabs.appendChild(tab);
  }
  $('empty').hidden = state.panes.size > 0;
  const cur = state.panes.get(state.active);
  $('current').textContent = cur
    ? `${cur.info.host === 'mac' ? '[MAC]' : '[PC]'} ${cur.info.title} - ${cur.info.state} - ${cur.info.cols}x${cur.info.rows}`
    : '-';
}

function spawn() {
  const req = ++state.req;
  state.wantFocus.add(req);
  const probe = state.panes.get(state.active);
  const dims = probe && probe.fit.proposeDimensions();
  send({
    t: 'spawn', req, profile: $('profile').value, workspace: $('workspace').value,
    cols: (dims && dims.cols) || 100, rows: (dims && dims.rows) || 30,
  });
}

function fillSelect(sel, items, value, label) {
  sel.replaceChildren(...items.map((it) => {
    const o = document.createElement('option');
    o.value = it.id;
    o.textContent = label(it);
    return o;
  }));
  if (value) sel.value = value;
}

function onMessage(msg) {
  switch (msg.t) {
    case 'hello':
      for (const id of [...state.panes.keys()]) dropPane(id); // a fresh snapshot follows
      fillSelect($('profile'), msg.profiles, msg.defaults.profile, (p) => `${p.host === 'mac' ? '[MAC]' : '[PC]'} ${p.label}`);
      fillSelect($('workspace'), msg.workspaces, msg.defaults.workspace, (w) => `${w.id} (${w.type})`);
      for (const info of msg.panes) ensurePane(info);
      $('link').textContent = `qmux ${msg.version}`;
      render();
      break;
    case 'snapshot': {
      const pane = state.panes.get(msg.pane);
      if (!pane) break;
      pane.term.reset();
      pane.term.resize(msg.cols, msg.rows);
      pane.term.write(msg.data);
      break;
    }
    case 'pane': {
      const pane = ensurePane(msg.pane);
      applySize(pane, msg.pane.cols, msg.pane.rows);
      render();
      break;
    }
    case 'spawned':
      ensurePane(msg.pane);
      if (state.wantFocus.delete(msg.req)) activate(msg.pane.id);
      break;
    case 'closed': dropPane(msg.pane); render(); break;
    case 'clients': $('clients').textContent = `${msg.n} client${msg.n === 1 ? '' : 's'}`; break;
    case 'error': $('link').textContent = `error: ${msg.message}`; break;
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
    $('link').textContent = 'disconnected, retrying';
    $('clients').textContent = '-';
    setTimeout(connect, Math.min(10000, 500 * 2 ** state.retry++));
  };
}

function tick() {
  const d = new Date();
  $('clock').textContent = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

let resizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(fitActive, 120);
});
$('new').addEventListener('click', spawn);
$('new-empty').addEventListener('click', spawn);
tick();
setInterval(tick, 10000);
connect();
