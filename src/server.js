// qmux hub entry point. Binds to 127.0.0.1, plus the PC's Tailscale address in tailscale mode.
// Never to 0.0.0.0 or a LAN address (see bindAddresses in remote.js).
// Usage: node src/server.js [--port N] [--no-open] [--run-dir DIR]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Guard, newToken } from './security.js';
import { acceptUpgrade, rejectUpgrade } from './ws.js';
import { PaneManager } from './panes.js';
import { windowsPtyInfo } from './screen.js';
import { bindAddresses } from './remote.js';
import { TunnelSupervisor } from './tunnel.js';
import { hostRegistry, profileHostProblems } from './hosts.js';
import { resolveDirs, listTargets, readTarget, checkTargetHost, isTargetName, publicTarget, publicTargetList } from './targets.js';
import { loadScopeLib } from './scope.js';
import { StatusMonitor } from './status.js';
import { BurpClient, quietFeed, signature } from './burp.js';
import { runBola } from './bola.js';
import { redactText } from './redact.js';
import { interlockCheck, GUARDED } from './interlock.js';
import { SignalBoard, loadSignalLib } from './signals.js';
import { CAPTURE_LINES, captureBody, writeCapture, previewText, PREVIEW_CONTEXT, PREVIEW_GAP_MS } from './capture.js';
import { syncShortlist } from './handoff.js';
import { gitStatus, gitDiff, publicStatus, workspaceDir } from './gitdiff.js';
import { checkNewWorkspace, checkHostCwds, loadRuntime, saveRuntime, WS_NAME } from './workspaces.js';
import { SEND_MAX, maskForRemote, sendBytes, sendTargets, secretRemotePanes, remotePanesText, remoteList } from './sendpane.js';
import { emptyLayout, sanitizeLayout, removePane, syncTargets } from '../public/layout.js';
import { execute, runLine, sourceText, defaultOptions, commandNames } from './commands.js';
import { BufferRing, BufferError, pastePlan } from './buffers.js';
import { PipeManager, PIPE_MAX_BYTES } from './pipes.js';
import { emptyMonitor, stepMonitor, windowOutputAt, publicAlerts } from './monitor.js';
import { writeState, readState } from './session.js';

const MONITOR_TICK_MS = 1000;
const MONITOR_SOON_MS = 100; // after output, the alerts are checked this soon

const MAX_LAYOUT_BYTES = 100_000;
const MAX_CMD_BODY = 32 * 1024;
const CONF_MAX_BYTES = 64 * 1024;
// source-file takes a bare *.conf name from the run dir (or the startup conf); never a path.
const CONF_NAME = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,62}\.conf$/;
const LOOPBACK_PEER = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

const OUTPUT_FRAME = 0x01;
const SLOW_CLIENT_BYTES = 8 << 20; // stop streaming to a client that falls this far behind

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const BIND = '127.0.0.1'; // always bound; the Mac reaches it through the reverse tunnel, or uses tailscale mode

function parseArgs(argv) {
  const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  const args = { port: config.port, open: true, runDir: path.join(ROOT, 'run'), config };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') args.port = Number(argv[++i]);
    else if (a === '--no-open') args.open = false;
    else if (a === '--run-dir') args.runDir = path.resolve(argv[++i]);
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!Number.isInteger(args.port) || args.port < 1 || args.port > 65535) throw new Error('invalid port');
  return args;
}

// Only these files are ever served. No path from the request touches the file system.
const JS = 'text/javascript; charset=utf-8';
const CSS = 'text/css; charset=utf-8';
const STATIC = {
  '/': ['public/index.html', 'text/html; charset=utf-8'],
  '/app.js': ['public/app.js', JS],
  '/layout.js': ['public/layout.js', JS],
  '/keys.js': ['public/keys.js', JS],
  '/ui.js': ['public/ui.js', JS],
  '/tree.js': ['public/tree.js', JS],
  '/copymode.js': ['public/copymode.js', JS],
  '/theme.css': ['public/theme.css', CSS],
  '/vendor/xterm.js': ['vendor/xterm/xterm/lib/xterm.js', JS],
  '/vendor/xterm.css': ['vendor/xterm/xterm/css/xterm.css', CSS],
  '/vendor/addon-fit.js': ['vendor/xterm/addon-fit/lib/addon-fit.js', JS],
  '/vendor/addon-search.js': ['vendor/xterm/addon-search/lib/addon-search.js', JS],
  '/vendor/addon-unicode11.js': ['vendor/xterm/addon-unicode11/lib/addon-unicode11.js', JS],
};

function openBrowser(url) {
  spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore' }).unref();
}

function healthCheck(port, token) {
  return new Promise((resolve) => {
    const req = http.get({ host: BIND, port, path: '/health', headers: { 'x-qmux-token': token }, timeout: 1500 },
      (res) => { res.resume(); resolve(res.statusCode === 200); });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

// A pre-shared key from QMUX_TOKEN keeps the same token across hub restarts,
// so clients that reconnect (a Mac waking from sleep) need no new URL.
export function resolveToken(value) {
  if (value === undefined || value === '') return newToken();
  if (!/^[A-Za-z0-9_-]{32,}$/.test(value)) {
    throw new Error('QMUX_TOKEN must be at least 32 characters of A-Z a-z 0-9 _ -');
  }
  return value;
}

// listenOn and tunnelSpawn are for tests only: listenOn replaces the addresses the servers listen
// on (the guard still allows exactly what bindAddresses(config) returns); tunnelSpawn replaces
// child_process.spawn for the reverse tunnel.
// env replaces process.env for the targets folder settings; probe overrides StatusMonitor options;
// spawnPty replaces the real PTY and handoffSpawn the ssh of the shortlist hand-off (all for tests).
// pipeMaxBytes (the pipe-pane cap) and monitorTickMs (the window alert timer) are for tests too.
export function startHub({ port, open, runDir, config, token: presetToken, ifaces, listenOn, tunnelSpawn, env = process.env, probe, burpFetch, bolaLib, spawnPty, handoffSpawn, gitExec, conf, log = () => {},
  pipeMaxBytes = PIPE_MAX_BYTES, monitorTickMs = MONITOR_TICK_MS }) {
  const token = resolveToken(presetToken);
  const addresses = bindAddresses(config, ifaces);
  const transport = addresses.length > 1 ? 'tailscale' : 'loopback';
  const tailscale = addresses.find((a) => a !== BIND) || null;
  const guard = new Guard({ port, token, extraHosts: tailscale ? [tailscale] : [] });
  const clients = new Set();
  const url = `http://${BIND}:${port}/?t=${token}`;
  const tailscaleUrl = tailscale ? `http://${tailscale}:${port}/?t=${token}` : null;
  // Hosts (stage 12, hosts.js): pc plus config.hosts[] and / or the legacy config.mac. A bad hosts[]
  // entry, a profile whose host is not defined, or a bad workspace hostCwds stops the hub here.
  // Every remote host runs panes over ssh (panes.js). macHost is the record the Mac-only features
  // get (shortlist, the bugbounty recon folder); for a mac-only config it carries exactly the
  // fields of config.mac. hello sends publicHosts() only.
  const hosts = hostRegistry(config);
  for (const w of hosts.warnings) log(`hosts: ${w}`);
  const hostProblems = profileHostProblems(config.profiles, hosts.list);
  if (hostProblems.length) throw new Error(`config: ${hostProblems.join('; ')}`);
  const remoteIds = hosts.list.filter((h) => h.kind === 'remote').map((h) => h.id);
  for (const [name, w] of Object.entries(config.workspaces || {})) {
    const why = w && typeof w === 'object' ? checkHostCwds(w.hostCwds, remoteIds) : null;
    if (why) throw new Error(`config: workspace ${JSON.stringify(String(name).slice(0, 32))}: ${why}`);
  }
  const labelOf = (id) => hosts.label(id);
  const macHost = hosts.hostById('mac');
  const macTargetsDir = () => (macHost && macHost.targetsDir) || dirs.macTargetsDir;
  // Reverse tunnel to the Mac (tunnel: true), so the Mac's own 127.0.0.1:<port> reaches the hub.
  const tunnelHost = hosts.tunnelHost();
  const tunnel = tunnelHost
    ? new TunnelSupervisor({ mac: tunnelHost, port, ...(tunnelSpawn ? { spawn: tunnelSpawn } : {}) })
    : null;
  // config.json's workspaces plus the runtime ones from run/workspaces.json (stage 9). One object,
  // shared with the PaneManager, so a workspace added at run time can open panes at once.
  const configWs = config.workspaces || {};
  const runtimeWs = loadRuntime(runDir, configWs, log, remoteIds);
  const workspaces = { ...configWs, ...runtimeWs };
  const wsCatalog = () => Object.entries(workspaces).map(([id, w]) => ({ id, type: w.type, ...(Object.hasOwn(runtimeWs, id) ? { runtime: true } : {}) }));
  const panes = new PaneManager({ profiles: config.profiles || {}, workspaces, hosts: hosts.list, ...(spawnPty ? { spawnPty } : {}) });

  // Targets (stage 6): cyber-base's targets folder, its scope matcher, the active target kept in
  // the run dir, and loopback status probes for the top bar. Folder paths never leave the hub.
  const dirs = resolveDirs(config, env);
  const scope = loadScopeLib(dirs.cyberBaseDir);
  const targetFile = path.join(runDir, 'target.json');
  const monitor = config.probes === false ? null : new StatusMonitor({ ...(config.probes || {}), ...(probe || {}) });
  let activeTarget = loadActiveTarget();

  function loadActiveTarget() {
    let name = null;
    try { name = JSON.parse(fs.readFileSync(targetFile, 'utf8')).name; } catch { return null; }
    return isTargetName(name) && readTarget(dirs.targetsDir, name, scope.lib) ? name : null;
  }

  function saveActiveTarget() {
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(targetFile, JSON.stringify({ name: activeTarget || '' }) + '\n');
  }

  // Read fresh every time, so edits to scope.txt and rules.md show up without a restart.
  function targetState() {
    const info = activeTarget ? readTarget(dirs.targetsDir, activeTarget, scope.lib) : null;
    return { target: publicTarget(info), targets: publicTargetList(listTargets(dirs.targetsDir)) };
  }

  // hello, status and target messages pass the leak interlock (interlock.js) before they leave.
  function outgoing(obj) {
    if (!GUARDED.has(obj.t)) return obj;
    const verdict = interlockCheck(obj);
    if (verdict.ok) return obj;
    log(`interlock blocked a ${obj.t} message: ${verdict.why}`);
    return { t: 'error', message: `interlock blocked a ${obj.t} message` };
  }

  function broadcast(obj) {
    const msg = JSON.stringify(outgoing(obj));
    for (const c of clients) c.send(msg);
  }

  if (monitor) monitor.on('change', (status) => broadcast({ t: 'status', status }));

  // Signals (stage 8): bugbounty panes ([PC] and every remote host) and BOLA diff hits, masked in signals.js and
  // checked again by the interlock on the way out. General panes never feed the board.
  const signalLib = loadSignalLib(dirs.cyberBaseDir);
  const signals = new SignalBoard({ lib: signalLib.lib, target: activeTarget });
  signals.on('signals', (entries) => broadcast({ t: 'signals', entries }));
  const signalState = (reset) => ({ t: 'signals', reset, entries: signals.list(), lib: signalLib.source });

  // Pane captures (Ctrl+Shift+S): a bugbounty pane goes to its target's evidence folder (the pane's
  // own target first, so evidence never lands in another program's folder), anything else to the
  // run dir. Returns { dir, rel }; rel is what the client sees.
  function captureDest(info) {
    if (info.workspaceType === 'bugbounty') {
      const t = [info.target, activeTarget].find((n) => n && readTarget(dirs.targetsDir, n, scope.lib));
      if (t) return { dir: path.join(dirs.targetsDir, t, 'findings', 'evidence'), rel: `targets/${t}/findings/evidence`, target: t };
    }
    return { dir: path.join(runDir, 'snapshots'), rel: 'run/snapshots', target: null };
  }

  // Shortlist hand-off (stage 8): Mac -> PC only, by hand ("Sync shortlist") or, when
  // config.shortlist.pollMs is set, every pollMs (at least a minute) while a target is active.
  // A change is broadcast; a failure or an unchanged file only answers the asking client.
  const shortCfg = config.shortlist || {};
  const shortPollMs = Number(shortCfg.pollMs) > 0 ? Math.max(60_000, Number(shortCfg.pollMs)) : 0;
  let shortBusy = null;
  let shortTimer = null;

  function runShortlistSync() {
    const target = activeTarget;
    const at = new Date().toISOString();
    const fail = (error) => Promise.resolve({ t: 'shortlist', target, ok: false, error, at });
    if (!target) return fail('no active target');
    if (!macHost) return fail('no Mac configured (config.mac or a hosts[] entry with id mac)');
    if (!readTarget(dirs.targetsDir, target, scope.lib)) return fail(`target ${target} is gone from the targets folder`);
    if (shortBusy) return shortBusy;
    shortBusy = syncShortlist({
      mac: macHost, macTargetsDir: macTargetsDir(), targetDir: path.join(dirs.targetsDir, target), target,
      ...(handoffSpawn ? { spawn: handoffSpawn } : {}),
    })
      .catch((err) => ({ ok: false, error: `could not save shortlist.json (${err.code || 'write error'})` }))
      .then((r) => {
        const msg = r.ok
          ? { t: 'shortlist', target, ok: true, changed: r.changed, items: r.items, bytes: r.bytes, at }
          : { t: 'shortlist', target, ok: false, missing: Boolean(r.missing), error: r.error, at };
        if (msg.ok && msg.changed) broadcast(msg);
        return msg;
      })
      .finally(() => { shortBusy = null; });
    return shortBusy;
  }

  if (shortPollMs) {
    shortTimer = setInterval(() => {
      if (activeTarget && macHost && clients.size) runShortlistSync().then((m) => { if (!m.ok && !m.missing) log(`shortlist sync: ${m.error}`); });
    }, shortPollMs);
    shortTimer.unref?.();
  }

  // Burp channel (stage 7). The quiet feed and every Burp call run only while a client is watching
  // AND a target is active -- a general workspace never asks to watch, so it makes no Burp traffic.
  // Raw history records stay on the hub keyed by signature; the client only ever sends a signature
  // back (for Repeater or evidence), never a request body or header.
  const burpCfg = config.burp === false ? null : (config.burp || {});
  const burp = burpCfg ? new BurpClient({ port: (config.probes && config.probes.burpMcpPort) || 9876, ...(burpFetch ? { fetchImpl: burpFetch } : {}) }) : null;
  const burpWatchers = new Set();
  let burpSeen = new Set();        // signatures already shown for the active target
  let burpRecords = new Map();     // signature -> raw (unmasked) record, this poll's window
  let burpTimer = null;
  let burpPolling = false;
  const burpInterval = Math.max(1000, Number(burpCfg && burpCfg.intervalMs) || 4000);
  const burpWindow = Math.max(50, Number(burpCfg && burpCfg.count) || 200);

  function burpCheckHost(host) {
    if (!activeTarget) return { ok: false };
    return checkTargetHost(dirs.targetsDir, activeTarget, host, scope.lib);
  }

  function resetBurpFeed() {
    burpSeen = new Set();
    burpRecords = new Map();
  }

  // Raw request/response written to targets/<target>/findings/evidence/, redacted by default so
  // no credential lands on disk. Returns the path (relative to the target folder) for the client.
  function saveEvidence(rec) {
    const dir = path.join(dirs.targetsDir, activeTarget, 'findings', 'evidence');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const slug = String(rec.path || '/').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'root';
    const stem = `${stamp}_${rec.method}_${slug}`;
    const reqLines = [`${rec.method} ${rec.path} HTTP/1.1`, `Host: ${rec.host}`,
      ...Object.entries(rec.reqHeaders || {}).flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map((x) => `${k}: ${x}`))];
    if (rec.reqBody) reqLines.push('', String(rec.reqBody));
    const respLines = [`HTTP/1.1 ${rec.status}`,
      ...Object.entries(rec.respHeaders || {}).flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map((x) => `${k}: ${x}`)), '', String(rec.respBody || '')];
    fs.writeFileSync(path.join(dir, `${stem}.req.txt`), redactText(reqLines.join('\r\n')));
    fs.writeFileSync(path.join(dir, `${stem}.resp.txt`), redactText(respLines.join('\r\n')));
    return `findings/evidence/${stem}.{req,resp}.txt`;
  }

  async function pollBurp() {
    if (!burp || burpPolling || burpWatchers.size === 0 || !activeTarget) return;
    burpPolling = true;
    try {
      const hist = await burp.proxyHistory({ count: burpWindow });
      if (!hist.ok) { broadcast({ t: 'burp', entries: [], dropped: null, down: true }); return; }
      const { entries, dropped } = quietFeed(hist.records, { checkHost: burpCheckHost, seen: burpSeen });
      for (const rec of hist.records) { const s = signature(rec); if (burpRecords.size < 1000) burpRecords.set(s, rec); }
      if (entries.length) broadcast({ t: 'burp', entries, dropped, down: false });
    } catch (err) {
      log(`burp poll failed: ${err.message}`);
    } finally {
      burpPolling = false;
    }
  }

  function startBurpLoop() {
    if (burpTimer || !burp) return;
    pollBurp();
    burpTimer = setInterval(() => { pollBurp(); }, burpInterval);
    if (burpTimer.unref) burpTimer.unref();
  }

  function stopBurpLoop() {
    if (burpTimer) clearInterval(burpTimer);
    burpTimer = null;
  }

  function broadcastClients() { broadcast({ t: 'clients', n: clients.size }); }

  if (tunnel) {
    tunnel.on('state', (st) => broadcast({ t: 'tunnel', tunnel: st }));
    tunnel.on('retry', ({ delay, message }) => log(`tunnel to the Mac down (${message}); retrying in ${Math.round(delay / 1000)} s`));
  }

  // Windows and splits, shared by every client like a tmux session. Clients send whole layouts;
  // the hub keeps only well-formed parts that point at live panes and broadcasts the result.
  let layout = emptyLayout();
  // display-popup (stage 11): at most one popup, shown on every connected page. Its pane carries
  // popup: true and is never placed in a window (the layout sanitizer leaves it out). It goes away
  // when the pane is closed (prefix Esc, the close button, kill-pane) and, with -E, when its
  // program exits. { pane, w, h, closeOnExit } | null
  let popup = null;
  const windowPanes = () => new Set(panes.list().filter((p) => p.popup !== true).map((p) => p.id));

  // pipe-pane (stage 11): a pane's output, masked line by line, appended to <run dir>/pipes/<name>.log.
  // Clients learn pane ids and file names only (`pipes`). A pipe stops when its pane exits or closes.
  const pipes = new PipeManager({ dir: path.join(runDir, 'pipes'), maxBytes: pipeMaxBytes, log });
  pipes.on('change', () => broadcast({ t: 'pipes', pipes: pipes.publicList() }));

  // monitor-activity / monitor-silence (stage 11): window alerts decided here, so every client shows
  // the same # and ~ marks. Checked on a timer, soon after output and after every layout change.
  const outputAt = new Map(); // pane id -> time of its last output
  let monitorMem = emptyMonitor();
  let alerts = [];
  let monitorSoon = null;
  function checkAlerts(now = Date.now()) {
    monitorMem = stepMonitor(monitorMem, { layout, lastOutput: (w) => windowOutputAt(w, outputAt), now });
    const next = publicAlerts(monitorMem.alerts);
    if (JSON.stringify(next) === JSON.stringify(alerts)) return;
    alerts = next;
    broadcast({ t: 'alerts', alerts });
  }
  const monitorTimer = setInterval(() => checkAlerts(), monitorTickMs);
  monitorTimer.unref?.();

  panes.on('update', (info) => broadcast({ t: 'pane', pane: info }));
  panes.on('update', (info) => {
    if (popup && popup.closeOnExit && info.id === popup.pane && info.state === 'exited') panes.close(info.id);
  });
  panes.on('update', (info) => { if (info.state === 'exited') pipes.stop(info.id); });
  panes.on('output', (id, data) => { const p = panes.get(id); if (p) signals.feed(p.info, data); });
  panes.on('output', (id, data) => {
    pipes.feed(id, data);
    outputAt.set(id, Date.now());
    if (!monitorSoon) {
      monitorSoon = setTimeout(() => { monitorSoon = null; checkAlerts(); }, MONITOR_SOON_MS);
      monitorSoon.unref?.();
    }
  });
  panes.on('closed', (id) => {
    signals.forget(id);
    pipes.stop(id);
    outputAt.delete(id);
    broadcast({ t: 'closed', pane: id });
    if (popup && popup.pane === id) {
      popup = null;
      broadcast({ t: 'popup', popup: null });
    }
    layout = removePane(layout, id);
    broadcast({ t: 'layout', layout });
    checkAlerts();
  });
  panes.on('output', (id, data) => {
    // Binary frame: type (1) | pane id (u32 BE) | raw bytes.
    const frame = Buffer.alloc(5 + data.length);
    frame[0] = OUTPUT_FRAME;
    frame.writeUInt32BE(id, 1);
    data.copy(frame, 5);
    for (const c of clients) {
      const queue = c.pending && c.pending.get(id);
      if (queue) { queue.push(frame); continue; }          // snapshot of this pane still on its way
      if (c.lagging) {
        if (c.bufferedAmount < (1 << 20)) syncClient(c); // caught up: resend screens, this chunk included
        continue;
      }
      if (c.bufferedAmount < SLOW_CLIENT_BYTES) c.send(frame);
      else c.lagging = true;
    }
  });

  // Sends every pane's current screen (plus scrollback), then whatever arrived meanwhile.
  function syncClient(ws) {
    ws.lagging = false;
    ws.pending = new Map();
    for (const info of panes.list()) {
      const id = info.id;
      ws.pending.set(id, []);
      panes.snapshot(id, ({ data, cols, rows }) => {
        ws.sendJSON({ t: 'snapshot', pane: id, cols, rows, data });
        for (const chunk of ws.pending.get(id) || []) ws.send(chunk);
        ws.pending.delete(id);
      });
    }
  }

  // clear-history (stage 14): { t: 'clear-history', pane } to every page, in stream order with the
  // pane's output frames. The hub queued the trim behind every byte it has parsed so far and every
  // page has been sent exactly those bytes, so both drop the same lines. A page still waiting for
  // this pane's snapshot gets the message after it (behind the frames queued meanwhile), since that
  // snapshot may have been taken before the trim.
  function broadcastClearHistory(id) {
    const msg = JSON.stringify(outgoing({ t: 'clear-history', pane: id }));
    for (const c of clients) {
      const queue = c.pending && c.pending.get(id);
      if (queue) queue.push(msg); else c.send(msg);
    }
  }

  // Saves a pane as plain, redacted text (Ctrl+Shift+S and capture-pane without -p).
  function saveCapture(id) {
    const pane = panes.get(id);
    if (!pane) return Promise.resolve({ ok: false, error: 'no such pane' });
    const info = { ...pane.info };
    const dest = captureDest(info);
    return new Promise((resolve) => panes.plainText(info.id, CAPTURE_LINES, (text) => {
      try {
        const now = new Date();
        const file = writeCapture(dest, info, captureBody({ info, target: dest.target, text, label: labelOf(info.host), now }), now);
        resolve({ ok: true, pane: info.id, file });
      } catch (err) {
        log(`capture of pane ${info.id} failed: ${err.message}`);
        resolve({ ok: false, pane: info.id, error: `could not save the capture (${err.code || 'write error'})` });
      }
    }));
  }

  // Command engine (stage 10): tmux options and key bindings live here and reach every client.
  const options = defaultOptions(config);
  const bindings = {};
  const confFile = path.resolve(conf || env.QMUX_CONF || path.join(runDir, 'qmux.conf'));
  const optionState = () => ({ t: 'options', options: { ...options }, bindings: { ...bindings } });
  // Paste buffers (stage 11): memory only, never on disk; every client gets the masked list.
  const buffers = new BufferRing({ onChange: () => broadcast({ t: 'buffers', buffers: buffers.publicList() }) });

  // Only the startup conf, or a bare *.conf name in the run dir. A regular file (no link), 64 KB at most.
  function readConf(arg) {
    let file;
    if (arg === undefined || arg === '' || arg === confFile) file = confFile;
    else if (typeof arg === 'string' && CONF_NAME.test(arg) && !arg.includes('..')) file = path.join(runDir, arg);
    else throw Object.assign(new Error('source-file: refused: only qmux.conf files in the run folder (a bare name like extra.conf)'), { code: 'EREFUSED', refused: true });
    const st = fs.lstatSync(file);
    if (!st.isFile()) throw Object.assign(new Error('not a file'), { code: 'EISDIR' });
    if (st.size > CONF_MAX_BYTES) throw Object.assign(new Error('too big'), { code: 'EFBIG' });
    return { label: file === confFile ? path.basename(confFile) : arg, text: fs.readFileSync(file, 'utf8') };
  }

  const infoOf = (id) => { const p = panes.get(id); return p ? p.info : null; };

  // Writes to the panes a send reaches (sendTargets: the aimed pane first). -> how many took it;
  // 0 when the aimed pane did not, and then nothing else is written.
  function writeAll(targets, bytesFor) {
    if (!panes.input(targets[0].id, bytesFor(targets[0]))) return 0;
    let n = 1;
    for (const t of targets.slice(1)) if (panes.input(t.id, bytesFor(t))) n++;
    return n;
  }

  // The `sent` answer when a send or paste would carry a secret into remote panes: the aimed pane's
  // host id and label, `remote` [{ pane, label }] for every remote pane the secret would reach and,
  // for a synchronized window, `synced` plus `mac` (the stage 11 name, kept for older pages: the
  // pane ids of `remote`, whatever their host). Labels only, never a host's connection detail.
  function secretWarn(pane, targets, secret, extra) {
    return {
      ok: false, warn: 'secret', host: pane.info.host, label: labelOf(pane.info.host), ...extra,
      remote: remoteList(secret, labelOf),
      ...(targets.length > 1 ? { mac: secret.map((t) => t.id), synced: targets.length } : {}),
    };
  }

  const cmdCtx = {
    layout: () => layout,
    setLayout: (next) => {
      layout = sanitizeLayout(next, windowPanes());
      broadcast({ t: 'layout', layout });
      checkAlerts();
    },
    panes: () => panes.list(),
    pane: infoOf,
    spawn: ({ profile, workspace, cols, rows }) => panes.spawn({ profile, workspace, cols, rows, target: spawnTarget(workspace) }),
    closePane: (id) => panes.close(id),
    input: (id, bytes) => panes.input(id, bytes),
    capture: (id, lines) => new Promise((resolve) => { if (!panes.plainText(id, lines, resolve)) resolve(''); }),
    // find-window (stage 13): a pane's screen masked exactly like the choose-tree preview.
    screenText: (id) => new Promise((resolve) => {
      const pane = panes.get(id);
      if (!pane) { resolve(''); return; }
      let screen = '';
      panes.plainText(id, pane.info.rows, (text) => { screen = text; });
      panes.plainText(id, pane.info.rows + PREVIEW_CONTEXT, (context) => resolve(previewText(screen, context)));
    }),
    saveCapture,
    options,
    setOption: (name, value) => { options[name] = value; broadcast(optionState()); },
    bindings,
    setBinding: (key, line) => {
      if (line === undefined) delete bindings[key]; else bindings[key] = line;
      broadcast(optionState());
    },
    get profiles() { return Object.keys(config.profiles || {}); },
    // A profile's host id (pc when it names none), for the host labels in profile lists (stage 12).
    profileHost: (name) => { const p = Object.hasOwn(config.profiles || {}, name) ? config.profiles[name] : null; return p && typeof p.host === 'string' ? p.host : 'pc'; },
    get workspaces() { return wsCatalog(); },
    defaults: { profile: config.defaultProfile, workspace: config.defaultWorkspace },
    readConf,
    buffers,
    bracketedPaste: (id) => panes.bracketedPaste(id),
    // display-popup (stage 11): the command checks the profile, the size and that no popup is open.
    clients: () => clients.size,
    popup: () => popup,
    openPopup: ({ profile, workspace, cols, rows, w, h, closeOnExit }) => {
      const info = panes.spawn({ profile, workspace, cols, rows, target: spawnTarget(workspace), popup: true });
      popup = { pane: info.id, w, h, closeOnExit: closeOnExit === true };
      broadcast({ t: 'popup', popup });
      return info;
    },
    pipes,
    alerts: () => alerts,
    hostLabel: labelOf, // [PC], [MAC], [VPS] ... in list-panes, choose-tree and secret messages
    // save-layout / restore-layout (stage 13): run/session-state.json only, structure only
    // (src/session.js), written atomically and read back under a size cap and a strict schema.
    sessionFile: { write: (state) => writeState(runDir, state), read: () => readState(runDir) },
    // select-pane -T (stage 14): panes.setTitle cleans and masks the title; the pane update reaches
    // every page like any title change.
    setPaneTitle: (id, title) => panes.setTitle(id, title),
    clearHistory: (id) => {
      if (!panes.clearHistory(id)) return false;
      broadcastClearHistory(id);
      return true;
    },
    log,
  };

  // New panes in a bugbounty workspace open under the active target; other workspaces never do.
  // Remote recon folders: macDir on the mac host (as before stage 12), and hostDirs[<id>] on any
  // other remote host that has a targetsDir in hosts[] (without one, its panes open in the
  // workspace's folder for that host).
  function spawnTarget(workspace) {
    const ws = Object.hasOwn(workspaces, workspace) ? workspaces[workspace] : null;
    if (!ws || ws.type !== 'bugbounty' || !activeTarget) return null;
    const info = readTarget(dirs.targetsDir, activeTarget, scope.lib);
    if (!info) throw new Error(`active target ${activeTarget} is gone from the targets folder; pick another`);
    const hostDirs = {};
    for (const h of hosts.list) {
      if (h.kind === 'remote' && h.id !== 'mac' && h.targetsDir) hostDirs[h.id] = `${h.targetsDir.replace(/\/+$/, '')}/${info.name}`;
    }
    return {
      name: info.name, maxRPS: info.rules.maxRPS,
      pcDir: path.join(dirs.targetsDir, info.name),
      macDir: `${macTargetsDir().replace(/\/+$/, '')}/${info.name}`,
      hostDirs,
    };
  }

  function handleMessage(ws, msg) {
    const reply = (obj) => ws.sendJSON(outgoing({ ...obj, req: msg.req })); // replies pass the interlock too
    switch (msg.t) {
      case 'ping': ws.sendJSON({ t: 'pong', id: msg.id }); return;
      case 'list': reply({ t: 'panes', panes: panes.list() }); return;
      case 'spawn':
        try {
          const workspace = msg.workspace ?? config.defaultWorkspace;
          const info = panes.spawn({
            profile: msg.profile ?? config.defaultProfile,
            workspace, cols: msg.cols, rows: msg.rows, target: spawnTarget(workspace),
          });
          reply({ t: 'spawned', pane: info });
        } catch (err) {
          reply({ t: 'error', message: err.message });
        }
        return;
      case 'target': {
        const name = typeof msg.name === 'string' ? msg.name : null;
        if (name === null) { reply({ t: 'error', message: 'target: name must be a string' }); return; }
        if (name !== '' && !(isTargetName(name) && readTarget(dirs.targetsDir, name, scope.lib))) {
          reply({ t: 'error', message: `unknown target: ${name.slice(0, 80)}` });
          return;
        }
        activeTarget = name || null;
        try { saveActiveTarget(); } catch (err) { log(`could not save the active target: ${err.message}`); }
        resetBurpFeed(); // a new target means a fresh feed; already-seen signatures do not carry over
        signals.reset(activeTarget); // and a fresh signals board
        broadcast({ t: 'target', ...targetState() });
        broadcast(signalState(true));
        if (!activeTarget) stopBurpLoop(); else if (burpWatchers.size) startBurpLoop();
        return;
      }
      case 'scope-check': {
        const name = typeof msg.target === 'string' ? msg.target.slice(0, 254) : '';
        const host = typeof msg.host === 'string' ? msg.host.slice(0, 300) : '';
        const r = checkTargetHost(dirs.targetsDir, name, host, scope.lib);
        reply(r.ok ? { t: 'scope-result', target: name, host, ok: true, via: r.via } : { t: 'scope-result', target: name, host, ok: false, why: r.why });
        return;
      }
      case 'input':
        // Typed keys (not scanned, like any typing). In a synchronized window (stage 11) they go to
        // every pane of it, each once; panes.input skips exited and reconnecting panes.
        for (const id of syncTargets(layout, msg.pane)) panes.input(id, msg.data);
        return;
      case 'resize':
        try { panes.resize(msg.pane, msg.cols, msg.rows); } catch (err) { reply({ t: 'error', message: err.message }); }
        return;
      case 'layout': {
        if (JSON.stringify(msg.layout ?? null).length > MAX_LAYOUT_BYTES) { reply({ t: 'error', message: 'layout too large' }); return; }
        layout = sanitizeLayout(msg.layout, windowPanes()); // a popup pane never goes into a window
        broadcast({ t: 'layout', layout });
        checkAlerts(); // a window this client made current loses its alert marks
        return;
      }
      case 'kill': panes.kill(msg.pane); return;
      case 'close': panes.close(msg.pane); return;
      case 'burp-watch': {
        // A client opens the Burp tab in a bugbounty workspace. General workspaces never send this.
        if (!burp) { reply({ t: 'burp', entries: [], dropped: null, down: true }); return; }
        if (msg.on) { burpWatchers.add(ws); if (activeTarget) startBurpLoop(); }
        else { burpWatchers.delete(ws); if (burpWatchers.size === 0) stopBurpLoop(); }
        return;
      }
      case 'burp-repeater': {
        if (!burp) { reply({ t: 'burp-action', action: 'repeater', ok: false, error: 'Burp MCP is not configured' }); return; }
        const rec = burpRecords.get(String(msg.sig || ''));
        if (!rec) { reply({ t: 'burp-action', action: 'repeater', ok: false, error: 'request not in the current window; refresh the feed' }); return; }
        const lines = Object.entries(rec.reqHeaders || {}).flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map((x) => `${k}: ${x}`));
        burp.sendToRepeater({ method: rec.method, url: rec.url, headerLines: lines, body: rec.reqBody || '' })
          .then((r) => reply({ t: 'burp-action', action: 'repeater', ok: r.ok, error: r.error }))
          .catch((err) => reply({ t: 'burp-action', action: 'repeater', ok: false, error: err.message }));
        return;
      }
      case 'burp-evidence': {
        const rec = burpRecords.get(String(msg.sig || ''));
        if (!activeTarget) { reply({ t: 'burp-action', action: 'evidence', ok: false, error: 'no active target' }); return; }
        if (!rec) { reply({ t: 'burp-action', action: 'evidence', ok: false, error: 'request not in the current window; refresh the feed' }); return; }
        try {
          const file = saveEvidence(rec);
          reply({ t: 'burp-action', action: 'evidence', ok: true, file });
        } catch (err) { reply({ t: 'burp-action', action: 'evidence', ok: false, error: err.message }); }
        return;
      }
      case 'burp-bola': {
        const info = activeTarget ? readTarget(dirs.targetsDir, activeTarget, scope.lib) : null;
        if (!info) { reply({ t: 'bola', ok: false, error: 'no active target' }); return; }
        if (info.rules.automatedAllowed === false) { reply({ t: 'bola', ok: false, error: 'rules.md forbids automated tooling for this target; BOLA diff is disabled' }); return; }
        const rec = burpRecords.get(String(msg.sig || '')) || null;
        const url = rec ? rec.url : (typeof msg.url === 'string' ? msg.url : null);
        const method = rec ? rec.method : (typeof msg.method === 'string' ? msg.method : 'GET');
        const body = rec ? rec.reqBody : (typeof msg.body === 'string' ? msg.body : undefined);
        if (!url) { reply({ t: 'bola', ok: false, error: 'no request selected' }); return; }
        runBola({ cyberBaseDir: dirs.cyberBaseDir, targetsDir: dirs.targetsDir, target: activeTarget, scopeLib: scope.lib, method, url, body, ...(bolaLib ? { bolaLib } : {}) })
          .then((r) => { reply({ t: 'bola', ...r }); if (r.ok && r.result) signals.addBola(r.result); })
          .catch((err) => reply({ t: 'bola', ok: false, error: err.message }));
        return;
      }
      case 'signals-clear':
        signals.reset(activeTarget);
        broadcast(signalState(true));
        return;
      case 'capture':
        saveCapture(msg.pane).then((r) => reply({ t: 'captured', ...r }));
        return;
      case 'cmd': {
        // Ctrl+B : (stage 10): one command line, or argv, run by the shared engine.
        const job = Array.isArray(msg.argv) ? execute(cmdCtx, msg.argv) : runLine(cmdCtx, typeof msg.line === 'string' ? msg.line : '');
        job.then((r) => reply({ t: 'cmd-result', ...r }));
        return;
      }
      case 'preview': {
        // choose-tree (stage 11): the selected pane's screen as masked plain text. One request per
        // client every PREVIEW_GAP_MS at most; screen rows only (8 kB cap). Never unmasked text.
        const id = Number.isInteger(msg.pane) ? msg.pane : null;
        const pane = id === null ? null : panes.get(id);
        const answer = (obj) => reply({ t: 'preview', pane: id, ...obj });
        if (!pane) { answer({ ok: false, error: 'no such pane' }); return; }
        const now = Date.now();
        if (now - (ws.previewAt || 0) < PREVIEW_GAP_MS) { answer({ ok: false, limited: true, error: 'too many preview requests' }); return; }
        ws.previewAt = now;
        const { cols, rows } = pane.info;
        let screen = '';
        // Both reads are queued back to back, so they see the same screen.
        panes.plainText(id, rows, (text) => { screen = text; });
        panes.plainText(id, rows + PREVIEW_CONTEXT, (context) => answer({ ok: true, cols, rows, text: previewText(screen, context) }));
        return;
      }
      case 'shortlist-sync':
        runShortlistSync().then((m) => { if (!(m.ok && m.changed)) reply(m); });
        return;
      case 'send-to-pane': {
        // Stage 9: text from one pane (or the send box) to another. No Enter unless execute is set.
        // A secret bound for a remote pane ([MAC], [VM], [VPS], ...) needs the sender's answer
        // first: mode 'masked' or 'raw'.
        const id = Number(msg.pane);
        const pane = panes.get(id);
        const sent = (obj) => reply({ t: 'sent', pane: Number.isInteger(id) ? id : null, ...obj });
        if (!pane) { sent({ ok: false, error: 'no such pane' }); return; }
        const st = pane.info.state;
        if (st === 'exited' || st === 'reconnecting') { sent({ ok: false, error: `pane ${id} is ${st}` }); return; }
        let text = typeof msg.text === 'string' ? msg.text : '';
        if (!text) { sent({ ok: false, error: 'nothing to send' }); return; }
        if (text.length > SEND_MAX) { sent({ ok: false, error: `too long (at most ${SEND_MAX} characters)` }); return; }
        const execute = msg.execute === true;
        // A synchronized window (stage 11): every live pane of it gets the text, and the remote
        // secret rule covers each remote pane reached. 'masked' masks for remote panes only.
        const targets = sendTargets(layout, id, infoOf);
        const secret = secretRemotePanes(targets, text);
        const masked = new Set(secret.map((t) => t.id));
        if (secret.length) {
          if (msg.mode !== 'masked' && msg.mode !== 'raw') {
            sent(secretWarn(pane, targets, secret, { execute }));
            return;
          }
          if (msg.mode === 'raw') log(`send-to-pane: unmasked text sent to ${remotePanesText(secret, labelOf)} on request`);
        }
        const textFor = (t) => (msg.mode === 'masked' && masked.has(t.id) ? maskForRemote(text) : text);
        const n = writeAll(targets, (t) => sendBytes(textFor(t), { execute, bracketed: panes.bracketedPaste(t.id) }));
        sent(n ? { ok: true, chars: textFor(targets[0]).length, execute, host: pane.info.host, ...(targets.length > 1 ? { synced: n } : {}) } : { ok: false, error: `pane ${id} does not take input` });
        return;
      }
      case 'buffer-set': {
        // Stage 11: a copy-mode copy (y / Enter, a mouse selection in copy mode, Ctrl+Shift+C)
        // becomes a paste buffer. The reply names the buffer; it never echoes the text.
        try {
          const r = buffers.set(typeof msg.text === 'string' ? msg.text : '');
          reply({ t: 'buffer-saved', ok: true, name: r.name, size: r.size });
        } catch (err) {
          if (!(err instanceof BufferError)) throw err;
          reply({ t: 'buffer-saved', ok: false, error: err.message });
        }
        return;
      }
      case 'buffer-paste': {
        // Stage 11: Ctrl+B ] (newest) and choose-buffer's Enter (by name). Written like send-to-pane
        // (no Enter); a buffer with a secret for a remote pane waits for mode 'masked' or 'raw'.
        const id = Number(msg.pane);
        const pane = panes.get(id);
        const sent = (obj) => reply({ t: 'sent', pane: Number.isInteger(id) ? id : null, ...obj });
        if (!pane) { sent({ ok: false, error: 'no such pane' }); return; }
        const st = pane.info.state;
        if (st === 'exited' || st === 'reconnecting') { sent({ ok: false, error: `pane ${id} is ${st}` }); return; }
        const name = typeof msg.name === 'string' ? msg.name : undefined;
        const mode = msg.mode === 'masked' || msg.mode === 'raw' ? msg.mode : undefined;
        // One plan per pane reached (stage 11: a synchronized window reaches every live pane of it).
        const targets = sendTargets(layout, id, infoOf);
        const plans = new Map(targets.map((t) => [t.id, pastePlan(buffers, { name, host: t.host, mode, bracketed: panes.bracketedPaste(t.id) })]));
        const plan = plans.get(id);
        const many = targets.length > 1;
        if (!plan.ok && !plan.warn) { sent({ ok: false, error: plan.error }); return; }
        const warned = targets.filter((t) => plans.get(t.id).warn);
        if (warned.length) { sent(secretWarn(pane, targets, warned, { execute: false, buffer: plan.name })); return; }
        const raw = targets.filter((t) => plans.get(t.id).raw);
        if (raw.length) log(`paste-buffer: unmasked ${plan.name} pasted into ${remotePanesText(raw, labelOf)} on request`);
        const n = writeAll(targets, (t) => plans.get(t.id).bytes);
        if (n && msg.delete === true) buffers.delete(plan.name);
        sent(n ? { ok: true, chars: plan.chars, execute: false, host: pane.info.host, buffer: plan.name, ...(many ? { synced: n } : {}) } : { ok: false, error: `pane ${id} does not take input` });
        return;
      }
      case 'workspace-add': {
        // + Workspace (stage 9): saved to run/workspaces.json, never config.json. Folders stay here.
        const r = checkNewWorkspace(msg, workspaces, remoteIds);
        if (!r.ok) { reply({ t: 'wsresult', action: 'add', ok: false, error: r.why }); return; }
        runtimeWs[r.name] = r.ws;
        try { saveRuntime(runDir, runtimeWs); } catch (err) {
          delete runtimeWs[r.name];
          reply({ t: 'wsresult', action: 'add', ok: false, error: `could not save run/workspaces.json (${err.code || 'write error'})` });
          return;
        }
        workspaces[r.name] = r.ws;
        reply({ t: 'wsresult', action: 'add', ok: true, name: r.name });
        broadcast({ t: 'workspaces', workspaces: wsCatalog() });
        return;
      }
      case 'workspace-remove': {
        const name = typeof msg.name === 'string' && WS_NAME.test(msg.name) ? msg.name : null;
        const fail = (error) => reply({ t: 'wsresult', action: 'remove', ok: false, error });
        if (!name || !Object.hasOwn(workspaces, name)) { fail('unknown workspace'); return; }
        if (!Object.hasOwn(runtimeWs, name)) { fail(`${name} comes from config.json; edit config.json to remove it`); return; }
        if (name === config.defaultWorkspace) { fail(`${name} is the default workspace`); return; }
        const open = panes.list().filter((p) => p.workspace === name).length;
        if (open) { fail(`close the ${open} pane${open === 1 ? '' : 's'} of ${name} first`); return; }
        const saved = runtimeWs[name];
        delete runtimeWs[name];
        try { saveRuntime(runDir, runtimeWs); } catch (err) {
          runtimeWs[name] = saved;
          fail(`could not save run/workspaces.json (${err.code || 'write error'})`);
          return;
        }
        delete workspaces[name];
        reply({ t: 'wsresult', action: 'remove', ok: true, name });
        broadcast({ t: 'workspaces', workspaces: wsCatalog() });
        return;
      }
      case 'git-status':
      case 'git-diff': {
        // Git Diff tab (stage 9): general workspaces only, read-only, in the workspace's PC folder.
        // The folder path itself never goes to the client.
        const kind = msg.t === 'git-status' ? 'gitstatus' : 'gitdiff';
        const name = typeof msg.workspace === 'string' ? msg.workspace : '';
        const wsCfg = Object.hasOwn(workspaces, name) ? workspaces[name] : null;
        const fail = (error) => reply({ t: kind, workspace: name.slice(0, 32), ok: false, error });
        if (!wsCfg) { fail('unknown workspace'); return; }
        if (wsCfg.type !== 'general') { fail('Git Diff is for general workspaces only'); return; }
        const dir = workspaceDir(wsCfg.cwd);
        if (!dir) { fail('the workspace folder does not exist on the PC'); return; }
        const job = kind === 'gitstatus'
          ? gitStatus(dir, gitExec ? { execFile: gitExec } : {}).then(publicStatus)
          : gitDiff(dir, typeof msg.file === 'string' ? msg.file : '', gitExec ? { execFile: gitExec } : {});
        job.then((r) => reply({ t: kind, workspace: name, ...r }))
          .catch((err) => { log(`git failed: ${err.message}`); fail('git failed'); });
        return;
      }
      default: reply({ t: 'error', message: `unknown message type: ${msg.t}` });
    }
  }

  function onRequest(req, res) {
    const u = new URL(req.url, 'http://placeholder');
    const verdict = guard.check(req, u);
    const headers = guard.securityHeaders();
    if (!verdict.ok) {
      res.writeHead(verdict.status, { ...headers, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`${verdict.status} ${verdict.reason}\n`);
      return;
    }
    if (u.pathname === '/api/cmd') { onCommandRequest(req, res, verdict, headers); return; }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, headers); res.end(); return;
    }
    // A token in the URL is traded for an HttpOnly cookie and removed from the address bar.
    if (verdict.via === 'query') {
      u.searchParams.delete('t');
      res.writeHead(302, { ...headers, 'Set-Cookie': guard.sessionCookie(), Location: u.pathname + u.search });
      res.end();
      return;
    }
    if (u.pathname === '/health') {
      res.writeHead(200, { ...headers, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, name: 'qmux', version: VERSION, clients: clients.size }));
      return;
    }
    const entry = STATIC[u.pathname];
    if (!entry) { res.writeHead(404, headers); res.end(); return; }
    fs.readFile(path.join(ROOT, entry[0]), (err, body) => {
      if (err) { res.writeHead(500, headers); res.end(); return; }
      res.writeHead(200, { ...headers, 'Content-Type': entry[1] });
      res.end(req.method === 'HEAD' ? undefined : body);
    });
  }

  // POST /api/cmd (stage 10): the qmux CLI. Loopback peers only, the token in the X-Qmux-Token
  // header only (never a cookie or the URL), a small JSON body { argv: [...] } or { line }.
  // The reply passes the same interlock as every WebSocket reply.
  function onCommandRequest(req, res, verdict, headers) {
    const answer = (status, obj) => {
      res.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    if (req.method !== 'POST') { res.writeHead(405, { ...headers, Allow: 'POST' }); res.end(); return; }
    if (verdict.via !== 'header') { answer(401, { ok: false, error: 'the token goes in the X-Qmux-Token header' }); return; }
    if (!LOOPBACK_PEER.has(req.socket.remoteAddress)) { answer(403, { ok: false, error: 'the command API is for this PC only' }); return; }
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) { answer(415, { ok: false, error: 'send application/json' }); return; }
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > MAX_CMD_BODY) { done = true; answer(413, { ok: false, error: 'command too long' }); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { answer(400, { ok: false, error: 'bad JSON' }); return; }
      if (!body || typeof body !== 'object') { answer(400, { ok: false, error: 'bad request' }); return; }
      const job = Array.isArray(body.argv) ? execute(cmdCtx, body.argv) : runLine(cmdCtx, typeof body.line === 'string' ? body.line : '');
      job.then((r) => answer(200, outgoing({ t: 'cmd-result', ...r })));
    });
  }

  function onUpgrade(req, socket, head) {
    socket.on('error', () => {});
    const u = new URL(req.url, 'http://placeholder');
    const verdict = guard.check(req, u);
    if (!verdict.ok) { rejectUpgrade(socket, verdict.status); return; }
    if (u.pathname !== '/ws') { rejectUpgrade(socket, 404); return; }
    const ws = acceptUpgrade(req, socket, head);
    if (!ws) return;
    clients.add(ws);
    ws.sendJSON(outgoing({
      t: 'hello', name: 'qmux', version: VERSION, prefix: options.prefix,
      options: { ...options }, bindings: { ...bindings }, commands: commandNames(),
      defaults: { profile: config.defaultProfile, workspace: config.defaultWorkspace }, hosts: hosts.publicHosts(),
      windowsPty: windowsPtyInfo(), transport, tunnel: tunnel ? tunnel.status() : null,
      ...panes.catalog(), workspaces: wsCatalog(), panes: panes.list(), layout,
      ...targetState(), status: monitor ? monitor.status() : null, scopeLib: scope.source,
      signals: signals.list(), signalLib: signalLib.source, buffers: buffers.publicList(), popup,
      pipes: pipes.publicList(), alerts,
    }));
    syncClient(ws);
    broadcastClients();
    ws.on('text', (text) => {
      let msg;
      try { msg = JSON.parse(text); } catch { return; }
      if (msg && typeof msg === 'object' && typeof msg.t === 'string') handleMessage(ws, msg);
    });
    ws.on('close', () => {
      clients.delete(ws);
      burpWatchers.delete(ws);
      if (burpWatchers.size === 0) stopBurpLoop();
      broadcastClients();
    });
  }

  // One server per address, same handlers. Never a wildcard listen.
  function listen(host) {
    return new Promise((resolve, reject) => {
      if (!host || host === '0.0.0.0' || host === '::') { reject(new Error(`refusing to listen on ${host}`)); return; }
      const server = http.createServer(onRequest);
      server.on('upgrade', onUpgrade);
      server.once('error', reject);
      server.listen(port, host, () => { server.off('error', reject); resolve(server); });
    });
  }

  const stopServers = (servers) => {
    for (const s of servers) { s.closeAllConnections(); s.close(); }
  };

  return (async () => {
    const servers = [];
    try {
      for (const host of listenOn || addresses) servers.push(await listen(host));
    } catch (err) {
      stopServers(servers);
      clearInterval(monitorTimer);
      panes.killAll();
      throw err;
    }
    fs.mkdirSync(runDir, { recursive: true });
    // qmux.conf (stage 10): run/qmux.conf or QMUX_CONF, if it exists. A bad line is logged with its
    // number and the rest still runs; the hub starts either way.
    let confReport = null;
    try {
      const c = readConf();
      const r = await sourceText(cmdCtx, c.text, c.label);
      confReport = { file: c.label, ran: r.ran, errors: r.errors };
      log(`${c.label}: ${r.ran} command${r.ran === 1 ? '' : 's'}${r.errors.length ? `, ${r.errors.length} bad line${r.errors.length === 1 ? '' : 's'}` : ''}`);
      for (const e of r.errors) log(e);
    } catch (err) {
      if (err.code !== 'ENOENT') log(`qmux.conf not loaded: ${err.code === 'EFBIG' ? 'larger than 64 KB' : err.code || err.message}`);
    }
    const info = { name: 'qmux', version: VERSION, pid: process.pid, host: BIND, port, token, url, transport, addresses, tailscaleUrl };
    fs.writeFileSync(path.join(runDir, 'hub.json'), JSON.stringify(info, null, 2));
    if (tunnel) tunnel.start();
    if (monitor) monitor.start();
    const close = () => {
      if (tunnel) tunnel.stop();
      if (monitor) monitor.stop();
      stopBurpLoop();
      signals.stop();
      if (shortTimer) clearInterval(shortTimer);
      clearInterval(monitorTimer);
      clearTimeout(monitorSoon);
      pipes.stopAll();
      panes.killAll();
      for (const c of clients) c.close(1001, 'hub shutting down');
      stopServers(servers);
    };
    return { server: servers[0], servers, info, panes, pipes, alerts: () => alerts, cmdCtx, confReport, layout: () => layout, tunnel, monitor, burp, pollBurp, signals, signalLib: signalLib.source, runShortlistSync, close };
  })();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  args.token = process.env.QMUX_TOKEN;
  args.log = (line) => console.log(line);
  try {
    const { info, close } = await startHub(args);
    const shutdown = () => { close(); setTimeout(() => process.exit(0), 500).unref(); };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    console.log(`qmux ${info.version} listening on ${info.addresses.map((a) => `http://${a}:${info.port}`).join(' and ')}`);
    console.log(`open: ${info.url}`);
    if (info.tailscaleUrl) console.log(`from the Mac over Tailscale: ${info.tailscaleUrl}`);
    console.log(`QMUX_READY ${JSON.stringify({ host: info.host, port: info.port, token: info.token })}`);
    if (args.open) openBrowser(info.url);
  } catch (err) {
    if (err.code === 'EADDRINUSE') {
      // A hub may already be running: reuse it instead of failing.
      let prev = null;
      try { prev = JSON.parse(fs.readFileSync(path.join(args.runDir, 'hub.json'), 'utf8')); } catch {}
      if (prev && prev.port === args.port && await healthCheck(args.port, prev.token)) {
        console.log(`qmux is already running: ${prev.url}`);
        if (args.open) openBrowser(prev.url);
        return;
      }
      console.error(`port ${args.port} is in use by another program`);
      process.exitCode = 1;
      return;
    }
    throw err;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(err.message); process.exitCode = 1; });
}
