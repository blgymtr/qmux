// Stage 9 Git Diff: porcelain parsing, masking, the non-repo case, secret files, and the hub
// wiring (general workspaces only, relative names, interlock-clean diff text).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { parseStatus, maskDiff, isSecretFile, gitStatus } from '../src/gitdiff.js';
import { interlockCheck } from '../src/interlock.js';
import { startHub } from '../src/server.js';
import { wsConnect } from './wsclient.js';

const AWS = 'AKIAABCDEFGHIJKLMNOP';
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvbWVyIn0.c2lnbmF0dXJlLXZhbHVl';
const KEYBODY = 'MIIEowIBAAKCAQEAsecretkeymaterial';
let root, repo, plain, hub, port;

class FakePty extends EventEmitter { write() {} resize() {} kill() { setImmediate(() => this.emit('exit', 1)); } }

const git = (...args) => execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, stdio: 'pipe' });

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-s9git-'));
  repo = path.join(root, 'repo');
  plain = path.join(root, 'plain');
  fs.mkdirSync(path.join(repo, 'sub'), { recursive: true });
  fs.mkdirSync(plain);
  git('init', '-q', '-b', 'feature/x');
  fs.writeFileSync(path.join(repo, 'app.js'), 'const a = 1;\n');
  fs.writeFileSync(path.join(repo, 'tokens.json'), '{}\n');
  fs.writeFileSync(path.join(repo, 'sub', 'k.txt'), 'nothing\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  fs.writeFileSync(path.join(repo, 'app.js'), `const a = 2;\nconst key = "${AWS}";\nfetch(u, { headers: { Authorization: "Bearer ${JWT}" } });\n`);
  fs.writeFileSync(path.join(repo, 'tokens.json'), `{"A":"Bearer ${JWT}"}\n`);
  fs.writeFileSync(path.join(repo, 'sub', 'k.txt'), `-----BEGIN RSA PRIVATE KEY-----\n${KEYBODY}\n-----END RSA PRIVATE KEY-----\n`);
  git('add', 'sub/k.txt'); // staged change
  fs.writeFileSync(path.join(repo, 'new file.txt'), 'x\n');
  port = 20000 + Math.floor(Math.random() * 20000);
  hub = await startHub({
    port, open: false, runDir: path.join(root, 'run'), env: {},
    config: {
      prefix: 'C-b', defaultProfile: 'sh', defaultWorkspace: 'code', probes: false, burp: false,
      profiles: { sh: { host: 'pc', label: 'sh', command: 'x' } },
      workspaces: { code: { type: 'general', cwd: path.join(repo, 'sub') }, plain: { type: 'general', cwd: plain },
        gone: { type: 'general', cwd: path.join(root, 'missing') }, bb: { type: 'bugbounty', cwd: repo } },
    },
    spawnPty: () => new FakePty(),
  });
});

after(() => {
  hub.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

const connect = () => wsConnect({ port, headers: { Origin: `http://127.0.0.1:${port}`, Cookie: `qmux_${port}=${hub.info.token}` } });

function assertClean(msg) {
  const text = JSON.stringify(msg);
  for (const s of [AWS, JWT, KEYBODY, root.replace(/\\/g, '\\\\'), root.replace(/\\/g, '/')]) assert.ok(!text.includes(s), `${msg.t} leaks ${s.slice(0, 12)}`);
  assert.equal(interlockCheck(msg).ok, true, JSON.stringify(interlockCheck(msg)));
}

test('parseStatus: branch, renames, untracked, unborn branch', () => {
  const out = ['## main...origin/main [ahead 1]', ' M src/a.js', 'R  new.js', 'old.js', '?? b c.txt', ''].join('\0');
  assert.deepEqual(parseStatus(out).branch, 'main');
  const files = parseStatus(out).files.map(({ raw, ...f }) => f);
  assert.deepEqual(files, [{ file: 'src/a.js', x: ' ', y: 'M' }, { file: 'new.js', x: 'R', y: ' ', from: 'old.js' }, { file: 'b c.txt', x: '?', y: '?' }]);
  assert.equal(parseStatus('## No commits yet on dev\0').branch, 'dev');
  assert.equal(parseStatus('## HEAD (no branch)\0').branch, 'HEAD (detached)');
});

test('maskDiff: tokens, secret headers and private key blocks', () => {
  const d = maskDiff(`+key=${AWS}\n-Authorization: Bearer ${JWT}\n+-----BEGIN OPENSSH PRIVATE KEY-----\n+${KEYBODY}\n+-----END OPENSSH PRIVATE KEY-----\n ok`);
  for (const s of [AWS, JWT, KEYBODY, 'BEGIN OPENSSH']) assert.ok(!d.includes(s), s);
  assert.match(d, / ok$/);
  assert.equal(interlockCheck({ t: 'gitdiff', diff: d, file: 'a' }).ok, true);
});

test('secret files keep their diff on the PC', () => {
  for (const f of ['tokens.json', 'x/headers.json', '.env', '.env.local', 'id_rsa', 'a/server.pem', 'k.key', 'credentials', 'secrets.yml']) assert.ok(isSecretFile(f), f);
  for (const f of ['app.js', 'environment.ts', 'tokens.js', 'keys.md']) assert.ok(!isSecretFile(f), f);
});

test('gitStatus: a folder that is not a repository is a clean answer', async () => {
  assert.deepEqual(await gitStatus(plain), { ok: true, repo: false });
});

test('interlock: gitdiff with unmasked text or a full path is blocked', () => {
  assert.equal(interlockCheck({ t: 'gitdiff', file: 'a.js', diff: `+${AWS}` }).ok, false);
  assert.equal(interlockCheck({ t: 'gitdiff', file: 'C:\\x\\a.js', diff: '' }).ok, false);
  assert.equal(interlockCheck({ t: 'gitstatus', files: [{ file: '../a.js', x: 'M', y: ' ' }] }).ok, false);
  assert.equal(interlockCheck({ t: 'gitstatus', files: [{ file: 'a.js', x: 'M', y: ' ', raw: 'a.js' }] }).ok, false);
  assert.equal(interlockCheck({ t: 'gitstatus', files: [{ file: '/abs/a.js', x: 'M', y: ' ' }] }).ok, false);
});

test('hub: status from a subfolder lists repo-relative names and the branch, nothing else', async () => {
  const c = await connect();
  await c.waitFor((m) => m.t === 'hello');
  c.send({ t: 'git-status', workspace: 'code' });
  const st = await c.waitFor((m) => m.t === 'gitstatus');
  assertClean(st);
  assert.equal(st.ok, true);
  assert.equal(st.repo, true);
  assert.equal(st.branch, 'feature/x');
  assert.deepEqual(st.files.map((f) => f.file).sort(), ['app.js', 'new file.txt', 'sub/k.txt', 'tokens.json']);
  for (const f of st.files) assert.deepEqual(Object.keys(f).sort(), ['file', 'x', 'y']);
  c.socket.destroy();
});

test('hub: diff text is masked; secret, untracked and unknown files are handled', async () => {
  const c = await connect();
  await c.waitFor((m) => m.t === 'hello');
  const ask = async (file) => { c.send({ t: 'git-diff', workspace: 'code', file }); const m = await c.waitFor((x) => x.t === 'gitdiff'); assertClean(m); return m; };
  const app = await ask('app.js');
  assert.equal(app.ok, true);
  assert.match(app.diff, /^# not staged\ndiff --git/);
  assert.match(app.diff, /\n\+const a = 2;/);
  assert.match(app.diff, /\*\*\*\*/);
  const key = await ask('sub/k.txt');
  assert.match(key.diff, /^# staged\n/);
  assert.match(key.diff, /private key/);
  const tok = await ask('tokens.json');
  assert.equal(tok.diff, '');
  assert.match(tok.note, /secret file/);
  assert.match((await ask('new file.txt')).note, /untracked/);
  const bad = await ask('../../etc/passwd');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /not in the change list/);
  c.socket.destroy();
});

test('hub: non-repo, missing folder, bugbounty and unknown workspaces', async () => {
  const c = await connect();
  await c.waitFor((m) => m.t === 'hello');
  const ask = async (workspace) => { c.send({ t: 'git-status', workspace }); const m = await c.waitFor((x) => x.t === 'gitstatus'); assertClean(m); return m; };
  assert.deepEqual(await ask('plain'), { t: 'gitstatus', workspace: 'plain', ok: true, repo: false });
  assert.match((await ask('gone')).error, /does not exist/);
  assert.match((await ask('bb')).error, /general workspaces only/);
  assert.match((await ask('nope')).error, /unknown workspace/);
  c.socket.destroy();
});
