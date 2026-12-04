// ConPTY bridge tests: real processes in a pseudo console (Windows only).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Pty } from '../src/pty.js';

const win = process.platform === 'win32';

function collect(pty) {
  const state = { text: '' };
  pty.on('data', (d) => { state.text += d.toString('utf8'); });
  return state;
}

function waitFor(state, pattern, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const t = setInterval(() => {
      if (pattern.test(state.text)) { clearInterval(t); resolve(); }
      else if (Date.now() - started > timeout) {
        clearInterval(t);
        reject(new Error(`timeout waiting for ${pattern}; got: ${JSON.stringify(state.text.slice(-300))}`));
      }
    }, 50);
  });
}

function exited(pty) {
  return new Promise((resolve) => {
    if (pty.exitCode !== null) resolve(pty.exitCode);
    else pty.on('exit', resolve);
  });
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

test('runs a command and reports its exit code', { skip: !win }, async () => {
  const pty = new Pty({ command: 'cmd.exe /d /c echo qmux-ready & exit /b 7' });
  const out = collect(pty);
  assert.equal(await exited(pty), 7);
  assert.match(out.text, /qmux-ready/);
});

test('PowerShell: input, resize and exit', { skip: !win }, async () => {
  const pty = new Pty({ command: 'powershell.exe -NoLogo -NoProfile', cols: 80, rows: 24 });
  const out = collect(pty);
  await new Promise((r) => pty.once('ready', r));
  assert.ok(pty.pid > 0);
  pty.write("Write-Output ('qm'+'ux'+(6*7))\r");
  await waitFor(out, /qmux42/);
  pty.resize(100, 30);
  pty.write("Write-Output ('w='+$Host.UI.RawUI.WindowSize.Width+'x'+$Host.UI.RawUI.WindowSize.Height)\r");
  await waitFor(out, /w=100x30/);
  pty.write('exit 3\r');
  assert.equal(await exited(pty), 3);
});

test('kill() ends an interactive shell and its process', { skip: !win }, async () => {
  const pty = new Pty({ command: 'cmd.exe /d /k' });
  const pid = await new Promise((r) => pty.once('ready', r));
  assert.ok(alive(pid));
  pty.kill();
  await exited(pty);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(alive(pid), false);
});

test('child dies when the hub side goes away (job object)', { skip: !win }, async () => {
  const pty = new Pty({ command: 'cmd.exe /d /k' });
  const pid = await new Promise((r) => pty.once('ready', r));
  pty.proc.kill(); // simulate a crashed hub: the bridge is killed without a KILL frame
  await exited(pty);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(alive(pid), false);
});

test('clean exit of a shell gives exit code 0', { skip: !win }, async () => {
  const pty = new Pty({ command: 'cmd.exe /d /k' });
  await new Promise((r) => pty.once('ready', r));
  pty.write('exit\r');
  assert.equal(await exited(pty), 0);
});
