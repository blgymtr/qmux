// qmux command line (stage 10): `qmux ls`, `qmux split-window -h`, `qmux send-keys -t 1 "dir" Enter`,
// `qmux capture-pane -t 1 -p`. Sends the words to the local hub (POST /api/cmd on 127.0.0.1) and
// prints the answer. The hub runs them with the same engine as Ctrl+B : and qmux.conf.
// The token comes from QMUX_TOKEN or the hub's session file run/hub.json, never from an argument
// or a URL. QMUX_RUN_DIR points at another run folder (the hub's --run-dir).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN_RE = /^[A-Za-z0-9_-]{32,}$/;

const USAGE = `usage: qmux <command> [arguments]     (no arguments: start the hub)
  qmux ls                          workspaces and their windows
  qmux list-windows | list-panes   what is open
  qmux new-window [-n name] [-t workspace] [profile]
  qmux split-window [-h|-v] [-p percent] [-t pane] [profile]
  qmux send-keys -t 1 "dir" Enter
  qmux capture-pane -t 1 -p
  qmux save-layout                 windows, splits and profile names to run/session-state.json
  qmux restore-layout [-a]         reopen them (an empty hub; -a appends after open windows)
  qmux list-commands               every command
The hub must be running. The token is read from QMUX_TOKEN or run/hub.json.`;

// -> { port, token } of the local hub, or throws with a message for the person.
export function hubSession(env = process.env) {
  const runDir = env.QMUX_RUN_DIR ? path.resolve(env.QMUX_RUN_DIR) : path.join(ROOT, 'run');
  let hub = null;
  try { hub = JSON.parse(fs.readFileSync(path.join(runDir, 'hub.json'), 'utf8')); } catch { /* not running, or never ran */ }
  let token = env.QMUX_TOKEN || (hub && hub.token) || '';
  if (!TOKEN_RE.test(token)) {
    throw new Error(env.QMUX_TOKEN ? 'QMUX_TOKEN must be at least 32 characters of A-Z a-z 0-9 _ -' : 'no hub session found (run/hub.json); start the hub with qmux first');
  }
  let port = hub && Number(hub.port);
  if (env.QMUX_PORT) port = Number(env.QMUX_PORT);
  if (!port) {
    try { port = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')).port; } catch { /* fall through */ }
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('cannot tell the hub port (run/hub.json or QMUX_PORT)');
  token = String(token);
  return { port, token };
}

// POST /api/cmd -> { status, body }
export function sendCommand({ port, token, argv, timeout = 15000 }) {
  const payload = Buffer.from(JSON.stringify({ argv }));
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: '/api/cmd', method: 'POST', timeout,
      headers: { Host: `127.0.0.1:${port}`, 'X-Qmux-Token': token, 'Content-Type': 'application/json', 'Content-Length': payload.length },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let body = null;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, body });
      });
    });
    req.on('timeout', () => { req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })); });
    req.on('error', reject);
    req.end(payload);
  });
}

// Runs the CLI. Returns the exit code; out / err take whole lines.
export async function run(argv, { env = process.env, out = (s) => process.stdout.write(s), err = (s) => process.stderr.write(s) } = {}) {
  if (!argv.length || argv[0] === '-h' || argv[0] === '--help' || argv[0] === 'help') { out(`${USAGE}\n`); return argv.length ? 0 : 2; }
  let session;
  try { session = hubSession(env); } catch (e) { err(`qmux: ${e.message}\n`); return 1; }
  let r;
  try { r = await sendCommand({ ...session, argv }); } catch (e) {
    err(e.code === 'ECONNREFUSED' ? `qmux: no hub answers on 127.0.0.1:${session.port}; start it with qmux\n` : `qmux: ${e.code || e.message}\n`);
    return 1;
  }
  const body = r.body || {};
  if (r.status === 401 && !body.error) { err('qmux: the hub refused the token (QMUX_TOKEN or run/hub.json is stale)\n'); return 1; }
  if (r.status !== 200) { err(`qmux: ${body.error || body.message || `the hub answered ${r.status}`}\n`); return 1; }
  if (body.t === 'error') { err(`qmux: ${body.message}\n`); return 1; }
  if (!body.ok) { err(`qmux: ${body.error}\n`); return 1; }
  if (body.output) out(body.output.endsWith('\n') ? body.output : `${body.output}\n`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
