// Stage 11 monitor-activity / monitor-silence: the window options in the shared layout (kept by
// sanitizeLayout), setw / showw, the pure flagging logic (stepMonitor) over given times, the marks
// (# and ~) in the status line and list-windows, the interlock on `alerts`, and a real hub that flags a
// window that is not the current one and clears the flag when the window is selected.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import * as L from '../public/layout.js';
import { statusWindows, alertMarks, alertTitle } from '../public/ui.js';
import { emptyMonitor, stepMonitor, windowOutputAt, publicAlerts } from '../src/monitor.js';
import { runLine } from '../src/commands.js';
import { interlockCheck, GUARDED } from '../src/interlock.js';
import { startHub } from '../src/server.js';
import { wsConnect } from './wsclient.js';

// Window 1: panes 1, 2 (current). Window 2: pane 3. Window 3: pane 4.
function threeWindows() {
  let s = L.addWindow(L.emptyLayout(), { pane: 1, workspace: 'home' });
  s = L.splitPane(s, 1, 2, 'row');
  s = L.addWindow(s, { pane: 3, workspace: 'home' });
  s = L.addWindow(s, { pane: 4, workspace: 'home' });
  return L.selectWindow(s, 1);
}

// ---------------------------------------------------------------- layout

test('layout: monitor options are set, cleared, validated and kept by sanitizeLayout', () => {
  const s = threeWindows();
  let on = L.setMonitorActivity(s, 2, true);
  on = L.setMonitorSilence(on, 3, 30);
  assert.equal(on.windows[1].monitorActivity, true);
  assert.equal(on.windows[2].monitorSilence, 30);
  assert.equal(s.windows[1].monitorActivity, undefined, 'the input is never mutated');
  assert.equal('monitorActivity' in L.setMonitorActivity(on, 2, false).windows[1], false, 'off leaves no field');
  assert.equal('monitorSilence' in L.setMonitorSilence(on, 3, 0).windows[2], false, '0 leaves no field');
  for (const bad of [-1, 1.5, 86401, 'x', NaN]) assert.throws(() => L.setMonitorSilence(s, 2, bad), /whole number of seconds from 0 to 86400/, String(bad));
  assert.equal(L.setMonitorSilence(s, 2, 86400).windows[1].monitorSilence, 86400);
  assert.throws(() => L.setMonitorActivity(s, 99, true), /no such window/);
  assert.throws(() => L.setMonitorSilence(s, 99, 5), /no such window/);

  const alive = new Set([1, 2, 3, 4]);
  const clean = L.sanitizeLayout(JSON.parse(JSON.stringify(on)), alive);
  assert.equal(clean.windows[1].monitorActivity, true);
  assert.equal(clean.windows[2].monitorSilence, 30);
  assert.equal('monitorActivity' in clean.windows[0], false);
  for (const bad of ['on', 1, 'true', {}, null]) {
    const raw = JSON.parse(JSON.stringify(on));
    raw.windows[1].monitorActivity = bad;
    assert.equal('monitorActivity' in L.sanitizeLayout(raw, alive).windows[1], false, JSON.stringify(bad));
  }
  for (const bad of [0, -5, 2.5, '30', 86401, 1e9, null, true]) {
    const raw = JSON.parse(JSON.stringify(on));
    raw.windows[2].monitorSilence = bad;
    assert.equal('monitorSilence' in L.sanitizeLayout(raw, alive).windows[2], false, JSON.stringify(bad));
  }
  let t = L.splitPane(clean, 3, 5, 'col');
  t = L.renameWindow(L.selectLayout(L.selectWindow(t, 2), 2, 'tiled'), 3, 'quiet');
  t = L.sanitizeLayout(t, new Set([1, 2, 3, 4, 5]));
  assert.equal(t.windows[1].monitorActivity, true, 'splits, layouts and selects keep it');
  assert.equal(t.windows[2].monitorSilence, 30, 'renames keep it');
  assert.equal(L.silenceOf(t.windows[2]), 30);
  assert.equal(L.silenceOf(t.windows[0]), 0);
  assert.equal(L.silenceOf({ monitorSilence: 'x' }), 0);
  assert.equal(L.silenceOf(null), 0);
});

// ---------------------------------------------------------------- pure logic

const outputs = (obj) => new Map(Object.entries(obj).map(([k, v]) => [Number(k), v]));
const step = (mem, layout, out, now) => stepMonitor(mem, { layout, lastOutput: (w) => windowOutputAt(w, out), now });

test('windowOutputAt: the newest output of any pane of the window', () => {
  const s = threeWindows();
  assert.equal(windowOutputAt(s.windows[0], outputs({ 1: 5, 2: 9, 3: 50 })), 9);
  assert.equal(windowOutputAt(s.windows[1], outputs({})), 0);
});

test('activity: output in a monitored window that is not current flags #, selecting it clears', () => {
  let lay = L.setMonitorActivity(threeWindows(), 2, true);
  let mem = step(emptyMonitor(), lay, outputs({}), 1000);
  assert.deepEqual(mem.alerts, {});
  // Output from before the window was first seen does not count.
  mem = step(emptyMonitor(), lay, outputs({ 3: 900 }), 1000);
  assert.deepEqual(mem.alerts, {});
  mem = step(mem, lay, outputs({ 3: 1500 }), 2000);
  assert.deepEqual(mem.alerts, { 2: { activity: true, silence: false } });
  assert.deepEqual(publicAlerts(mem.alerts), [{ window: 2, activity: true, silence: false }]);
  // It stays while another window is current, even with no more output.
  mem = step(mem, lay, outputs({ 3: 1500 }), 9000);
  assert.equal(mem.alerts[2].activity, true);
  // An unmonitored window (3) and the current window (1) never flag.
  mem = step(mem, lay, outputs({ 1: 9500, 2: 9500, 3: 1500, 4: 9500 }), 10_000);
  assert.deepEqual(Object.keys(mem.alerts), ['2']);
  // Selecting window 2 clears it; output while it is current does not flag it.
  lay = L.selectWindow(lay, 2);
  mem = step(mem, lay, outputs({ 3: 1500 }), 11_000);
  assert.deepEqual(mem.alerts, {});
  mem = step(mem, lay, outputs({ 3: 11_500 }), 12_000);
  assert.deepEqual(mem.alerts, {});
  // Leaving it: output from before the switch does not count, output after it does.
  lay = L.selectWindow(lay, 1);
  mem = step(mem, lay, outputs({ 3: 12_500 }), 13_000);
  assert.deepEqual(mem.alerts, {}, 'output while it was still current');
  mem = step(mem, lay, outputs({ 3: 13_000 }), 13_500);
  assert.deepEqual(mem.alerts, {}, 'output at the very moment of the switch');
  mem = step(mem, lay, outputs({ 3: 13_600 }), 14_000);
  assert.equal(mem.alerts[2].activity, true);
  // Turning the option off clears the flag; turning it on again ignores older output.
  lay = L.setMonitorActivity(lay, 2, false);
  mem = step(mem, lay, outputs({ 3: 13_600 }), 15_000);
  assert.deepEqual(mem.alerts, {});
  lay = L.setMonitorActivity(lay, 2, true);
  mem = step(mem, lay, outputs({ 3: 14_900 }), 16_000);
  assert.deepEqual(mem.alerts, {}, 'output before the option went on');
  mem = step(mem, lay, outputs({ 3: 16_100 }), 17_000);
  assert.equal(mem.alerts[2].activity, true);
});

test('silence: no output for N seconds in a window that is not current flags ~, selecting it clears', () => {
  let lay = L.setMonitorSilence(threeWindows(), 3, 10);
  let mem = step(emptyMonitor(), lay, outputs({ 4: 500 }), 1000);
  mem = step(mem, lay, outputs({ 4: 500 }), 10_999);
  assert.deepEqual(mem.alerts, {}, 'counted from when the option was set, not from older output');
  mem = step(mem, lay, outputs({ 4: 500 }), 11_000);
  assert.deepEqual(mem.alerts, { 3: { activity: false, silence: true } });
  mem = step(mem, lay, outputs({ 4: 12_000 }), 12_500);
  assert.equal(mem.alerts[3].silence, true, 'output later does not clear it; selecting does');
  lay = L.selectWindow(lay, 3);
  mem = step(mem, lay, outputs({ 4: 12_000 }), 30_000);
  assert.deepEqual(mem.alerts, {}, 'never on the current window');
  lay = L.selectWindow(lay, 1);
  mem = step(mem, lay, outputs({ 4: 12_000 }), 31_000);
  mem = step(mem, lay, outputs({ 4: 35_000 }), 40_999);
  assert.deepEqual(mem.alerts, {}, 'the clock restarts at the switch away and at each output');
  mem = step(mem, lay, outputs({ 4: 35_000 }), 45_000);
  assert.equal(mem.alerts[3].silence, true);
  // A new value restarts the clock; 0 turns it off and clears the flag.
  lay = L.setMonitorSilence(lay, 3, 20);
  mem = step(mem, lay, outputs({ 4: 35_000 }), 46_000);
  assert.equal(mem.alerts[3].silence, true, 'the flag stays until selected');
  lay = L.setMonitorSilence(lay, 3, 0);
  mem = step(mem, lay, outputs({ 4: 35_000 }), 47_000);
  assert.deepEqual(mem.alerts, {});
  // Both options at once: both flags.
  lay = L.setMonitorActivity(L.setMonitorSilence(lay, 3, 5), 3, true);
  mem = step(mem, lay, outputs({ 4: 35_000 }), 48_000);
  mem = step(mem, lay, outputs({ 4: 48_500 }), 49_000);
  assert.deepEqual(mem.alerts[3], { activity: true, silence: false });
  mem = step(mem, lay, outputs({ 4: 48_500 }), 53_500);
  assert.deepEqual(mem.alerts[3], { activity: true, silence: true });
  // A window that goes away takes its flags along.
  lay = L.removePane(lay, 4);
  mem = step(mem, lay, outputs({}), 54_000);
  assert.deepEqual(mem.alerts, {});
  assert.deepEqual(Object.keys(mem.seen).sort(), ['1', '2']);
});

test('marks: # and ~ in the status line and the sidebar helpers, never on the current window', () => {
  const s = threeWindows();
  const alerts = { 2: { activity: true, silence: false }, 3: { activity: true, silence: true }, 1: { activity: true, silence: true } };
  const titleOf = (id) => `p${id}`;
  assert.equal(statusWindows(s, titleOf, 24, 0, (id) => alerts[id] || null), '0:p2* 1:p3# 2:p4#~');
  assert.equal(statusWindows(s, titleOf), '0:p2* 1:p3 2:p4', 'no alerts given');
  assert.equal(alertMarks({ activity: false, silence: true }), '~');
  assert.equal(alertMarks(null), '');
  assert.equal(alertMarks({ activity: 'yes' }), '');
  assert.match(alertTitle({ activity: true, silence: true }), /# activity.*~ silence.*Selecting the window clears it/);
  assert.equal(alertTitle(null), '');
});

test('interlock: alerts carry window ids and two flags only', () => {
  assert.ok(GUARDED.has('alerts'));
  assert.equal(interlockCheck({ t: 'alerts', alerts: [{ window: 2, activity: true, silence: false }] }).ok, true);
  for (const bad of [
    { t: 'alerts', alerts: [{ window: 2, activity: true }] },
    { t: 'alerts', alerts: [{ window: 2, activity: true, silence: false, title: 'x' }] },
    { t: 'alerts', alerts: [{ window: 0, activity: true, silence: false }] },
    { t: 'alerts', alerts: [{ window: 2, activity: 1, silence: false }] },
    { t: 'alerts', alerts: {} },
    { t: 'alerts', alerts: [], extra: 1 },
    { t: 'hello', alerts: [{ window: 'x', activity: true, silence: true }] },
  ]) assert.equal(interlockCheck(bad).ok, false, JSON.stringify(bad));
});

// ---------------------------------------------------------------- commands

function ctxWith(alerts = []) {
  const panes = new Map([1, 2, 3, 4].map((id) => [id, { id, host: 'pc', state: 'running', title: `p${id}`, cols: 80, rows: 24, workspace: 'home' }]));
  let lay = threeWindows();
  return {
    options: { 'base-index': 0 }, bindings: {},
    layout: () => lay, setLayout: (l) => { lay = L.sanitizeLayout(l, new Set(panes.keys())); },
    pane: (id) => panes.get(id) || null, panes: () => [...panes.values()],
    alerts: () => alerts, log() {},
  };
}

test('setw / showw: monitor-activity on|off|toggle, monitor-silence seconds; list-windows shows # and ~', async () => {
  const ctx = ctxWith([{ window: 2, activity: true, silence: false }, { window: 3, activity: false, silence: true }]);
  let r = await runLine(ctx, 'setw -t 1 monitor-activity on');
  assert.equal(r.ok, true, r.error);
  assert.equal(r.output, 'monitor-activity on for window 1: marked # when it has output while another window is shown');
  assert.equal(ctx.layout().windows[1].monitorActivity, true);
  assert.equal((await runLine(ctx, 'setw -t 1 monitor-activity')).output, 'monitor-activity off for window 1', 'no value toggles');
  await runLine(ctx, 'setw -t 1 monitor-activity');
  assert.equal(ctx.layout().windows[1].monitorActivity, true);
  await runLine(ctx, 'setw -u -t 1 monitor-activity');
  assert.equal('monitorActivity' in ctx.layout().windows[1], false);
  r = await runLine(ctx, 'setw -t 2 monitor-silence 30');
  assert.equal(r.output, 'monitor-silence 30 s for window 2: marked ~ after 30 s without output');
  assert.equal(ctx.layout().windows[2].monitorSilence, 30);
  assert.equal((await runLine(ctx, 'showw -t 2')).output, 'synchronize-panes off\nmonitor-activity off\nmonitor-silence 30');
  assert.equal((await runLine(ctx, 'showw -t 2 monitor-silence')).output, 'monitor-silence 30');
  assert.equal((await runLine(ctx, 'setw -t 2 monitor-silence 0')).output, 'monitor-silence off for window 2');
  assert.equal('monitorSilence' in ctx.layout().windows[2], false);
  await runLine(ctx, 'setw -t 2 monitor-silence 86400');
  assert.equal((await runLine(ctx, 'setw -u -t 2 monitor-silence')).output, 'monitor-silence off for window 2');
  for (const [line, why] of [
    ['setw monitor-silence', /needs a number of seconds/], ['setw monitor-silence -1', /unknown flag|from 0 to 86400/],
    ['setw monitor-silence 86401', /from 0 to 86400/], ['setw monitor-silence 1.5', /from 0 to 86400/], ['setw monitor-silence soon', /from 0 to 86400/],
    ['setw monitor-activity maybe', /monitor-activity must be on or off/], ['setw monitor-bell on', /unknown or unsafe window option/],
  ]) {
    const x = await runLine(ctx, line);
    assert.equal(x.ok, false, line);
    assert.match(x.error, why, line);
  }
  const lines = (await runLine(ctx, 'list-windows')).output.split('\n');
  assert.match(lines[0], /^0: p2\* \(2 panes\)/);
  assert.match(lines[1], /^1: p3# \(1 pane\)/);
  assert.match(lines[2], /^2: p4~ \(1 pane\)/);
});

// ---------------------------------------------------------------- a real hub

let root, hub, port, c;
const ptys = [];
class FakePty extends EventEmitter {
  constructor(o) { super(); this.opts = o; this.writes = []; }
  write(d) { this.writes.push(d); }
  resize() {}
  kill() { setImmediate(() => this.emit('exit', 1)); }
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-s11mon-'));
  port = 20000 + Math.floor(Math.random() * 20000);
  hub = await startHub({
    port, open: false, runDir: path.join(root, 'run'), env: {}, monitorTickMs: 50,
    config: {
      port, prefix: 'C-b', defaultProfile: 'sh', defaultWorkspace: 'home', probes: false, burp: false,
      profiles: { sh: { host: 'pc', label: 'sh', command: 'x' } },
      workspaces: { home: { type: 'general', cwd: root } },
    },
    spawnPty: (o) => { const p = new FakePty(o); ptys.push(p); return p; },
  });
  c = await wsConnect({ port, headers: { Origin: `http://127.0.0.1:${port}`, Cookie: `qmux_${port}=${hub.info.token}` } });
  const hello = await c.waitFor((m) => m.t === 'hello');
  assert.deepEqual(hello.alerts, []);
});

after(() => {
  c.socket.destroy();
  hub.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

let req = 0;
async function spawn() {
  const r = ++req;
  c.send({ t: 'spawn', workspace: 'home', profile: 'sh', cols: 80, rows: 24, req: r });
  const pane = (await c.waitFor((m) => m.req === r && m.t === 'spawned')).pane;
  return { id: pane.id, pty: ptys.at(-1) };
}
async function cmd(line) { const r = ++req; c.send({ t: 'cmd', line, req: r }); return c.waitFor((m) => m.t === 'cmd-result' && m.req === r); }
const alertsMsg = (pred) => c.waitFor((x) => x.t === 'alerts' && pred(x.alerts));
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

test('hub: a window that is not current is flagged # on output and ~ on silence; selecting clears; every page agrees', async () => {
  const a = await spawn();
  const b = await spawn();
  const q = await spawn();
  let lay = L.addWindow(L.emptyLayout(), { pane: a.id, workspace: 'home' });
  lay = L.addWindow(lay, { pane: b.id, workspace: 'home' });
  lay = L.addWindow(lay, { pane: q.id, workspace: 'home' });
  lay = L.selectWindow(lay, lay.windows[0].id);
  c.send({ t: 'layout', layout: lay });
  const shared = await c.waitFor((x) => x.t === 'layout' && x.layout.windows.length === 3);
  const [w0, w1, w2] = shared.layout.windows.map((w) => w.id);

  let r = await cmd('setw -t 0 monitor-activity on');
  assert.equal(r.ok, true, r.error);
  r = await cmd('setw -t 1 monitor-activity on');
  assert.equal(r.ok, true, r.error);
  await sleep(20);
  a.pty.emit('data', Buffer.from('current window output\r\n'));
  b.pty.emit('data', Buffer.from('build finished\r\n'));
  q.pty.emit('data', Buffer.from('not monitored\r\n'));
  let got = await alertsMsg((list) => list.length > 0);
  assert.deepEqual(got, { t: 'alerts', alerts: [{ window: w1, activity: true, silence: false }] });
  assert.equal(interlockCheck(got).ok, true);
  assert.match((await cmd('list-windows')).output.split('\n')[1], /^1: .*# \(1 pane\)/);

  // A page that connects now sees the same flag.
  const c2 = await wsConnect({ port, headers: { Origin: `http://127.0.0.1:${port}`, Cookie: `qmux_${port}=${hub.info.token}` } });
  const hello = await c2.waitFor((x) => x.t === 'hello');
  c2.socket.destroy();
  assert.deepEqual(hello.alerts, [{ window: w1, activity: true, silence: false }]);

  // select-window clears it at once.
  r = await cmd('select-window -t 1');
  assert.equal(r.ok, true, r.error);
  got = await alertsMsg((list) => list.length === 0);
  assert.deepEqual(got.alerts, []);

  // Silence: window 2 (not current) with no output for 1 s.
  r = await cmd('setw -t 2 monitor-silence 1');
  assert.equal(r.ok, true, r.error);
  const t0 = Date.now();
  got = await alertsMsg((list) => list.some((x) => x.window === w2 && x.silence));
  assert.ok(Date.now() - t0 >= 900, 'not before the silence time');
  assert.deepEqual(got.alerts, [{ window: w2, activity: false, silence: true }]);

  // A client layout that makes window 2 current (a click in the sidebar) clears it too.
  c.send({ t: 'layout', layout: L.selectWindow(hub.layout(), w2) });
  got = await alertsMsg((list) => list.length === 0);
  assert.deepEqual(got.alerts, []);
  assert.equal(hub.layout().current, w2);
  assert.equal(hub.layout().windows.find((w) => w.id === w2).monitorSilence, 1, 'the option itself stays');
  assert.ok(w0 && w1);
});
