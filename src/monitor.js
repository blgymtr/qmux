// monitor-activity / monitor-silence (stage 11): window alerts, decided on the hub so every client
// shows the same marks. Pure functions over times; the hub calls stepMonitor on a timer, after
// output and after every layout change.
//   activity (#): monitor-activity is on, the window is not the current one, and one of its panes
//                 wrote output after the window was last current (or after the option went on).
//   silence (~):  monitor-silence is N > 0, the window is not the current one, and none of its panes
//                 wrote for N seconds (counted from the last output, the last time the window was
//                 current, or the time the option was set, whichever is latest).
// A flag stays until the window becomes the current one (select-window, a click, any client's
// layout with that window current) or its option is turned off. The current window is the shared
// layout's `current`, the same one every client shows.
import { leaves, silenceOf } from '../public/layout.js';

// mem: { current, seen: { [window]: ms }, act: { [window]: ms }, sil: { [window]: { n, at } },
//        alerts: { [window]: { activity, silence } } }
export function emptyMonitor() {
  return { current: null, seen: {}, act: {}, sil: {}, alerts: {} };
}

// The time of the newest output of any pane of the window (0 when none). outputAt: Map pane -> ms.
export function windowOutputAt(win, outputAt) {
  let t = 0;
  for (const id of leaves(win.root)) t = Math.max(t, Number(outputAt.get(id)) || 0);
  return t;
}

// One evaluation at time `now`. lastOutput(win) -> ms of the window's newest output (0 = none).
// Returns the next mem; mem.alerts holds the flagged windows only. The input mem is not changed.
export function stepMonitor(prev, { layout, lastOutput, now }) {
  const mem = { current: layout.current ?? null, seen: {}, act: {}, sil: {}, alerts: {} };
  for (const w of layout.windows) {
    const id = w.id;
    const current = id === layout.current;
    // The current window, and the one that just stopped being current, are "seen" now: only
    // output after this moment counts as activity.
    const seen = current || prev.current === id || !Object.hasOwn(prev.seen, id) ? now : prev.seen[id];
    mem.seen[id] = seen;
    const actOn = w.monitorActivity === true;
    const n = silenceOf(w);
    if (actOn) mem.act[id] = Object.hasOwn(prev.act, id) ? prev.act[id] : now;
    if (n) mem.sil[id] = prev.sil[id] && prev.sil[id].n === n ? prev.sil[id] : { n, at: now };
    if (current) continue;
    const was = prev.alerts[id] || {};
    const out = lastOutput(w);
    const activity = actOn && (was.activity === true || out > Math.max(seen, mem.act[id]));
    const silence = n > 0 && (was.silence === true || now - Math.max(out, seen, mem.sil[id].at) >= n * 1000);
    if (activity || silence) mem.alerts[id] = { activity, silence };
  }
  return mem;
}

// What clients get: [{ window, activity, silence }], in window id order.
export function publicAlerts(alerts) {
  return Object.entries(alerts).map(([id, a]) => ({ window: Number(id), activity: a.activity === true, silence: a.silence === true }))
    .sort((a, b) => a.window - b.window);
}
