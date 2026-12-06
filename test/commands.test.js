// Stage 10 command engine: the parser, every command against a fake hub context, qmux.conf
// sourcing and the security rules (no OS commands, no secrets in replies, OPSEC for [MAC]).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../public/layout.js';
import { tokenize, parseArgs, execute, runLine, sourceText, keyBytes, findCommand, commandNames, quoteWord, defaultOptions } from '../src/commands.js';
import { PrefixHandler } from '../public/keys.js';
import { interlockCheck } from '../src/interlock.js';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvbWVyIn0.c2lnbmF0dXJlLXZhbHVl';

// A hub context with panes 1..n in one window of workspace home.
function fakeCtx({ n = 2, hosts = {} } = {}) {
  const panes = new Map();
  let lay = L.emptyLayout();
  let next = 1;
  const ctx = {
    logs: [], inputs: [], closed: [], spawned: [], conf: {},
    options: defaultOptions({ prefix: 'C-b' }),
    bindings: {},
    profiles: ['sh', 'zsh'],
    workspaces: [{ id: 'home', type: 'general' }, { id: 'bb', type: 'bugbounty' }],
    defaults: { profile: 'sh', workspace: 'home' },
    layout: () => lay,
    setLayout: (l) => { lay = L.sanitizeLayout(l, new Set(panes.keys())); },
    panes: () => [...panes.values()],
    pane: (id) => panes.get(id) || null,
    spawn: ({ profile, workspace, cols, rows }) => {
      if (!ctx.profiles.includes(profile)) throw new Error('unknown profile');
      const id = next++;
      const info = { id, host: hosts[id] || (profile === 'zsh' ? 'mac' : 'pc'), profile, workspace, title: profile, cols, rows, state: 'running' };
      panes.set(id, info);
      ctx.spawned.push(info);
      return info;
    },
    closePane: (id) => { panes.delete(id); ctx.closed.push(id); lay = L.removePane(lay, id); },
    input: (id, bytes) => { ctx.inputs.push([id, bytes]); return true; },
    // Stage 14.2: like PaneManager.setTitle / the hub's clearHistory, recorded.
    titles: [], cleared: [],
    setPaneTitle: (id, title) => {
      const p = panes.get(id);
      if (!p) return null;
      ctx.titles.push([id, title]);
      if (title) { p.title = title; p.customTitle = true; } else { delete p.customTitle; p.title = p.profile; }
      return { ...p };
    },
    clearHistory: (id) => { if (!panes.has(id)) return false; ctx.cleared.push(id); return true; },
    capture: async (id) => `screen of ${id}\nAuthorization: Bearer abc.def\n${JWT}`,
    saveCapture: async (id) => ({ ok: true, file: `run/snapshots/pane-${id}.txt` }),
    setOption: (k, v) => { ctx.options[k] = v; },
    setBinding: (k, v) => { if (v === undefined) delete ctx.bindings[k]; else ctx.bindings[k] = v; },
    readConf: (arg) => {
      const name = arg ?? 'qmux.conf';
      if (!/^[A-Za-z0-9_-]+\.conf$/.test(name)) throw Object.assign(new Error('refused'), { code: 'EREFUSED' });
      if (!Object.hasOwn(ctx.conf, name)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return { label: name, text: ctx.conf[name] };
    },
    log: (l) => ctx.logs.push(l),
  };
  for (let i = 0; i < n; i++) {
    const info = ctx.spawn({ profile: 'sh', workspace: 'home', cols: 100, rows: 30 });
    lay = i === 0 ? L.addWindow(lay, { pane: info.id, workspace: 'home' }) : L.splitPane(lay, info.id - 1, info.id, 'row');
  }
  return ctx;
}
const run = (ctx, line) => runLine(ctx, line);

test('tokenize: quotes, escapes and comments', () => {
  assert.deepEqual(tokenize('send-keys -t 1 "dir /b" Enter'), ['send-keys', '-t', '1', 'dir /b', 'Enter']);
  assert.deepEqual(tokenize(`bind K send-keys 'echo "hi"' Enter # note`), ['bind', 'K', 'send-keys', 'echo "hi"', 'Enter']);
  assert.deepEqual(tokenize('a "x \\" y" b\\ c'), ['a', 'x " y', 'b c']);
  assert.deepEqual(tokenize('rename-window a#b'), ['rename-window', 'a#b'], '# inside a word is text');
  assert.deepEqual(tokenize('set "#"'), ['set', '#']);
  assert.deepEqual(tokenize('   # only a comment'), []);
  assert.deepEqual(tokenize(''), []);
  assert.deepEqual(tokenize("''"), ['']);
  assert.throws(() => tokenize('say "open'), /missing closing quote/);
  assert.throws(() => tokenize("say 'open"), /missing closing quote/);
  assert.throws(() => tokenize('x'.repeat(5000)), /too long/);
  for (const w of ['plain', 'two words', "it's", 'a"b', '#x', '']) assert.deepEqual(tokenize(`cmd ${quoteWord(w)}`), ['cmd', w]);
});

test('parseArgs: tmux getopt rules', () => {
  const spec = findCommand('split-window');
  assert.deepEqual(parseArgs(spec, ['-hd', '-p30', 'sh']), { flags: { h: true, d: true, p: '30' }, args: ['sh'] });
  assert.deepEqual(parseArgs(spec, ['-p', '40', '--', '-weird']).args, ['-weird']);
  assert.throws(() => parseArgs(spec, ['-x']), /unknown flag -x/);
  assert.throws(() => parseArgs(spec, ['-p']), /needs a value/);
  assert.throws(() => parseArgs(spec, ['a', 'b']), /too many arguments/);
  assert.deepEqual(parseArgs(findCommand('resize-pane'), ['-L', '5']).args, ['5']);
  assert.equal(parseArgs(findCommand('capture-pane'), ['-S', '-100', '-p']).flags.S, '-100');
  assert.throws(() => parseArgs(findCommand('send-keys'), ['--evil', 'x']), /unknown option/);
});

test('every tmux short name resolves to its command', () => {
  const short = { ls: 'list-sessions', lsw: 'list-windows', lsp: 'list-panes', neww: 'new-window', splitw: 'split-window',
    renamew: 'rename-window', killp: 'kill-pane', killw: 'kill-window', swapp: 'swap-pane', rotatew: 'rotate-window',
    breakp: 'break-pane', joinp: 'join-pane', resizep: 'resize-pane', selectl: 'select-layout', send: 'send-keys',
    capturep: 'capture-pane', set: 'set-option', bind: 'bind-key', unbind: 'unbind-key', source: 'source-file' };
  for (const [a, name] of Object.entries(short)) assert.equal(findCommand(a)?.name, name, a);
  for (const name of ['list-commands', 'list-keys']) assert.ok(findCommand(name));
  assert.ok(commandNames().includes('capturep'));
});

test('no command runs an OS program', async () => {
  const ctx = fakeCtx();
  for (const line of ['run-shell "calc.exe"', 'run calc', 'if-shell true "kill-server"', 'respawn-pane cmd', 'new-session', 'kill-server']) {
    const r = await run(ctx, line);
    assert.equal(r.ok, false, line);
    assert.match(r.error, /not available in qmux/);
  }
  // pipe-pane exists since stage 11, but never with a command: one bare file name only.
  for (const line of ['pipe-pane "cat > x"', 'pipep -o cat x.log', 'pipe-pane "tee /tmp/x"']) {
    const r = await run(ctx, line);
    assert.equal(r.ok, false, line);
    assert.match(r.error, /never pipes into a (command|program)/, line);
  }
  const r = await run(ctx, 'new-window "powershell -c calc"');
  assert.equal(r.ok, false);
  assert.match(r.error, /not a profile/);
  assert.match((await run(ctx, 'split-window cmd.exe')).error, /not a profile/);
  assert.match((await run(ctx, 'bind X run-shell calc')).error, /not available/);
  assert.match((await run(ctx, 'frobnicate')).error, /unknown command/);
  assert.equal(ctx.spawned.length, 2, 'nothing new was started');
});

test('listing commands', async () => {
  const ctx = fakeCtx();
  const ls = await run(ctx, 'ls');
  assert.equal(ls.ok, true);
  assert.match(ls.output, /^home: 1 window \(general\) \(current\)$/m);
  assert.match(ls.output, /^bb: 0 windows \(bugbounty\)$/m);
  assert.match((await run(ctx, 'lsw')).output, /^0: sh\* \(2 panes\) \[home\]/);
  ctx.options['base-index'] = 1;
  assert.match((await run(ctx, 'list-windows')).output, /^1: /);
  const lsp = (await run(ctx, 'lsp')).output.split('\n');
  assert.equal(lsp.length, 2);
  assert.match(lsp[1], /^1: %2 \[PC\] sh 100x30 running \[home\] \(active\)$/);
  assert.match((await run(ctx, 'list-panes -a')).output, /^1\.0: %1/m);
  assert.match((await run(ctx, 'list-commands')).output, /^send-keys \(send\) /m);
  ctx.bindings.K = 'kill-window';
  ctx.bindings.x = null;
  const keys = (await run(ctx, 'list-keys')).output;
  assert.match(keys, /^prefix Space +next layout/m);
  assert.match(keys, /^prefix K +kill-window$/m);
  assert.match(keys, /^prefix x +\(unbound\)$/m);
  assert.doesNotMatch(keys, /close the pane/, 'an unbound default is not listed twice');
});

test('windows and panes: new, split, rename, kill', async () => {
  const ctx = fakeCtx({ n: 1 });
  let r = await run(ctx, 'new-window -n logs -t bb');
  assert.equal(r.ok, true, r.error);
  let lay = ctx.layout();
  assert.equal(lay.windows.length, 2);
  assert.equal(lay.windows[1].name, 'logs');
  assert.equal(lay.windows[1].workspace, 'bb');
  assert.equal(lay.current, lay.windows[1].id);
  assert.match((await run(ctx, 'neww -t nowhere')).error, /unknown workspace/);
  r = await run(ctx, 'splitw -h -p 30 -t 1 zsh');
  assert.equal(r.ok, true, r.error);
  lay = ctx.layout();
  assert.equal(lay.windows[0].root.dir, 'row');
  assert.equal(Math.round(lay.windows[0].root.sizes[1] * 100), 30);
  assert.equal(ctx.spawned.at(-1).profile, 'zsh');
  assert.equal(ctx.spawned.at(-1).cols, 49, 'the new pane gets half the width');
  assert.match((await run(ctx, 'split-window -p 5')).error, /percent/);
  assert.equal((await run(ctx, 'rename-window -t 0 "my work"')).ok, true);
  assert.equal(ctx.layout().windows[0].name, 'my work');
  assert.equal((await run(ctx, 'kill-pane -t %3')).ok, true);
  assert.deepEqual(ctx.closed, [3]);
  assert.equal((await run(ctx, 'killw -t 1')).ok, true);
  assert.equal(ctx.layout().windows.length, 1);
  assert.match((await run(ctx, 'kill-pane -t 99')).error, /no pane 99/);
  assert.match((await run(ctx, 'kill-pane -t "1;x"')).error, /bad pane target/);
});

test('layout commands: select-layout, next-layout, swap, rotate, resize, break, join', async () => {
  const ctx = fakeCtx({ n: 3 });
  const leaves = () => L.leaves(L.currentWindow(ctx.layout()).root);
  assert.equal((await run(ctx, 'selectl main-vertical')).output, 'main-vertical');
  assert.equal(L.currentWindow(ctx.layout()).root.dir, 'row');
  assert.match((await run(ctx, 'select-layout spiral')).error, /unknown layout/);
  assert.equal((await run(ctx, 'next-layout')).output, 'tiled');
  assert.equal((await run(ctx, 'select-layout -n')).output, 'even-horizontal');
  assert.equal((await run(ctx, 'previous-layout')).output, 'tiled');
  await run(ctx, 'select-layout even-horizontal');
  assert.deepEqual(leaves(), [1, 2, 3]);
  await run(ctx, 'swap-pane -U');            // active is 3: swaps with 2
  assert.deepEqual(leaves(), [1, 3, 2]);
  await run(ctx, 'swapp -s 1 -t 2');
  assert.deepEqual(leaves(), [2, 3, 1]);
  await run(ctx, 'rotate-window');
  assert.deepEqual(leaves(), [3, 1, 2]);
  await run(ctx, 'rotatew -D');
  assert.deepEqual(leaves(), [2, 3, 1]);
  const before = L.currentWindow(ctx.layout()).root.sizes[0];
  assert.equal((await run(ctx, 'resize-pane -t 2 -R 10')).ok, true);
  assert.ok(L.currentWindow(ctx.layout()).root.sizes[0] > before);
  assert.match((await run(ctx, 'resizep -t 2')).error, /give a direction/);
  assert.equal((await run(ctx, 'resize-pane -Z -t 2')).ok, true);
  assert.equal(L.currentWindow(ctx.layout()).zoom, true);
  assert.equal((await run(ctx, 'break-pane -s 3 -n solo')).ok, true);
  assert.equal(ctx.layout().windows.length, 2);
  assert.equal(L.currentWindow(ctx.layout()).name, 'solo');
  assert.equal((await run(ctx, 'join-pane -h -s 3 -t 1')).ok, true);
  assert.equal(ctx.layout().windows.length, 1);
  assert.deepEqual(leaves(), [2, 1, 3]);
  assert.match((await run(ctx, 'join-pane -s 1 -t 1')).error, /same pane/);
  assert.match((await run(ctx, 'joinp')).error, /usage/);
  assert.equal((await run(ctx, 'select-pane -t 1')).ok, true);
  assert.equal(L.currentWindow(ctx.layout()).active, 1);
});

test('select-pane -T: pins a title without changing the active pane; -T "" unpins', async () => {
  const ctx = fakeCtx({ n: 3 });
  const active = () => L.currentWindow(ctx.layout()).active;
  assert.equal(active(), 3);
  const before = ctx.layout();
  let r = await run(ctx, 'select-pane -T "build box"');
  assert.equal(r.ok, true);
  assert.match(r.output, /pane %3: title pinned/);
  assert.deepEqual(ctx.titles.at(-1), [3, 'build box'], 'no -t: the current pane');
  assert.equal(ctx.layout(), before, 'the layout (and the active pane) did not change');
  r = await run(ctx, 'selectp -t %1 -T logs');
  assert.equal(r.ok, true);
  assert.deepEqual(ctx.titles.at(-1), [1, 'logs'], '-t picks the pane');
  assert.equal(active(), 3, 'still the same active pane');
  assert.equal(ctx.pane(1).customTitle, true);
  r = await run(ctx, "select-pane -t 1 -T ''");
  assert.match(r.output, /pane %1: title follows the shell again/);
  assert.equal(ctx.pane(1).customTitle, undefined);
  assert.equal(active(), 3);
  // With a direction flag the title goes to that neighbour (as in tmux); still no selection.
  r = await run(ctx, 'select-pane -L -t 2 -T left');
  assert.equal(r.ok, true);
  assert.deepEqual(ctx.titles.at(-1), [1, 'left']);
  assert.equal(active(), 3);
  assert.match((await run(ctx, 'select-pane -t 9 -T x')).error, /no pane 9/);
  assert.match((await run(ctx, 'select-pane -T')).error, /-T needs a value/);
  // The reply is masked like every reply.
  r = await run(ctx, `select-pane -t 2 -T "${JWT}"`);
  assert.ok(!JSON.stringify(r).includes(JWT));
  // Plain select-pane still selects.
  assert.equal((await run(ctx, 'select-pane -t 1')).ok, true);
  assert.equal(active(), 1);
});

test('clear-history / clearhist [-t pane]: the hub drops the pane history', async () => {
  const ctx = fakeCtx({ n: 2 });
  let r = await run(ctx, 'clear-history');
  assert.equal(r.ok, true);
  assert.equal(r.output, 'pane %2: history cleared');
  assert.deepEqual(ctx.cleared, [2], 'no -t: the current pane');
  r = await run(ctx, 'clearhist -t %1');
  assert.equal(r.ok, true);
  assert.deepEqual(ctx.cleared, [2, 1]);
  assert.equal(L.currentWindow(ctx.layout()).active, 2, 'the active pane does not change');
  assert.match((await run(ctx, 'clear-history -t 7')).error, /no pane 7/);
  assert.match((await run(ctx, 'clear-history -t x')).error, /bad pane target/);
  assert.match((await run(ctx, 'clear-history extra')).error, /too many arguments/);
  assert.deepEqual(ctx.cleared, [2, 1]);
  assert.equal(findCommand('clearhist').name, 'clear-history');
  assert.ok(commandNames().includes('clear-history') && commandNames().includes('clearhist'));
  const bare = { ...ctx, clearHistory: undefined };
  assert.match((await run(bare, 'clear-history -t 1')).error, /not available/);
});

test('send-keys: key names, literal text, no control characters', async () => {
  const ctx = fakeCtx();
  assert.equal((await run(ctx, 'send-keys -t 1 "dir" Enter')).ok, true);
  assert.deepEqual(ctx.inputs.at(-1), [1, 'dir\r']);
  await run(ctx, 'send -t 2 C-c C-d Escape Tab Up Down Left Right');
  assert.equal(ctx.inputs.at(-1)[1], '\x03\x04\x1b\t\x1b[A\x1b[B\x1b[D\x1b[C');
  await run(ctx, 'send -l -t 1 Enter');
  assert.deepEqual(ctx.inputs.at(-1), [1, 'Enter'], '-l sends key names as text');
  await run(ctx, 'send -t 1 "a\x1b[31mb\x07"');
  assert.deepEqual(ctx.inputs.at(-1), [1, 'a[31mb'], 'control characters in text are dropped');
  assert.equal(keyBytes('C-a'), '\x01');
  assert.equal(keyBytes('M-x'), '\x1bx');
  assert.equal(keyBytes('hello'), null);
  assert.match((await run(ctx, 'send-keys -t 1')).error, /usage/);
});

test('send-keys to a [MAC] pane: secrets stay on the PC unless asked', async () => {
  const ctx = fakeCtx({ n: 2, hosts: { 2: 'mac' } });
  const r = await run(ctx, `send-keys -t 2 "curl -H 'Authorization: Bearer ${JWT}'" Enter`);
  assert.equal(r.ok, false);
  assert.match(r.error, /\[MAC\].*secret/);
  assert.ok(!r.error.includes(JWT));
  assert.equal(ctx.inputs.length, 0, 'nothing was sent');
  assert.equal((await run(ctx, `send-keys --mask -t 2 "token ${JWT}" Enter`)).ok, true);
  assert.equal(ctx.inputs.at(-1)[1], 'token ****\r');
  assert.equal((await run(ctx, `send-keys --raw -t 2 "${JWT}"`)).ok, true);
  assert.equal(ctx.inputs.at(-1)[1], JWT);
  assert.match(ctx.logs.at(-1), /unmasked text sent to \[MAC\] pane 2/);
  assert.equal((await run(ctx, `send-keys -t 1 "${JWT}"`)).ok, true, 'a [PC] pane takes it as is');
  ctx.pane(2).state = 'reconnecting';
  assert.match((await run(ctx, 'send -t 2 ls')).error, /reconnecting/);
});

test('capture-pane is redacted; without -p it saves a file', async () => {
  const ctx = fakeCtx();
  const r = await run(ctx, 'capture-pane -p -t 1');
  assert.equal(r.ok, true);
  assert.match(r.output, /^screen of 1/);
  assert.match(r.output, /Authorization: Bearer \*\*\*\*/);
  assert.ok(!r.output.includes(JWT));
  assert.equal((await run(ctx, 'capturep -t 2')).output, 'saved: run/snapshots/pane-2.txt');
  let asked = 0;
  ctx.capture = async (id, lines) => { asked = lines; return ''; };
  await run(ctx, 'capture-pane -p -S -100');
  assert.equal(asked, 130);
  await run(ctx, 'capture-pane -p -S -');
  assert.equal(asked, 2000);
  await run(ctx, 'capture-pane -p');
  assert.equal(asked, 30);
});

test('set-option accepts only the safe options', async () => {
  const ctx = fakeCtx();
  assert.equal((await run(ctx, 'set -g prefix C-a')).ok, true);
  assert.equal(ctx.options.prefix, 'C-a');
  assert.match((await run(ctx, 'set prefix M-x')).error, /unsupported prefix/);
  assert.equal((await run(ctx, 'set-option history-limit 20000')).ok, true);
  assert.equal(ctx.options['history-limit'], 20000);
  assert.match((await run(ctx, 'set history-limit 9999999')).error, /100 to 50000/);
  await run(ctx, 'set mouse');
  assert.equal(ctx.options.mouse, 'off', 'mouse without a value toggles');
  await run(ctx, 'set base-index 1');
  await run(ctx, 'set escape-time 0');
  assert.equal(ctx.options['escape-time'], 0);
  await run(ctx, 'set -u escape-time');
  assert.equal(ctx.options['escape-time'], 500);
  for (const bad of ['default-shell /bin/sh', 'default-command calc', 'status-right "#(calc)"', '@x 1']) {
    assert.match((await run(ctx, `set ${bad}`)).error, /unknown or unsafe option/, bad);
  }
  assert.match((await run(ctx, 'show-options')).output, /^base-index 1$/m);
});

test('font-size and theme options (stage 14.3): whole numbers 10..24 and four presets only', async () => {
  const ctx = fakeCtx();
  assert.equal(ctx.options['font-size'], 14);
  assert.equal(ctx.options.theme, 'warm-dark');
  assert.equal((await run(ctx, 'set -g font-size 15')).ok, true);
  assert.equal(ctx.options['font-size'], 15);
  for (const bad of ['9', '25', 'abc', '14.5', '-14', '1e1', '15px', "''"]) {
    const r = await run(ctx, `set -g font-size ${bad}`);
    assert.equal(r.ok, false, bad);
    assert.match(r.error, /font-size must be a whole number from 10 to 24/, bad);
    assert.equal(ctx.options['font-size'], 15, `${bad}: the value stays`);
  }
  assert.match((await run(ctx, 'set font-size')).error, /needs a value/);
  assert.equal((await run(ctx, 'set -u font-size')).ok, true);
  assert.equal(ctx.options['font-size'], 14);
  for (const name of ['slate-dark', 'high-contrast', 'paper-light', 'warm-dark']) {
    assert.equal((await run(ctx, `set -g theme ${name}`)).ok, true, name);
    assert.equal(ctx.options.theme, name);
  }
  await run(ctx, 'set theme paper-light');
  for (const bad of ['Paper-Light', 'red', "'#ffffff'", "'warm-dark;color:red'", 'url(x)', '__proto__', 'constructor', "''"]) {
    const r = await run(ctx, `set theme ${bad}`);
    assert.equal(r.ok, false, bad);
    assert.match(r.error, /theme must be one of: warm-dark, slate-dark, high-contrast, paper-light/, bad);
    assert.equal(ctx.options.theme, 'paper-light', `${bad}: the value stays`);
  }
  assert.equal((await run(ctx, 'set -u theme')).ok, true);
  assert.equal(ctx.options.theme, 'warm-dark');
  assert.match((await run(ctx, 'show-options font-size')).output, /^font-size 14$/);
  assert.match((await run(ctx, 'show-options')).output, /^theme warm-dark$/m);
  // qmux.conf lines take the same path.
  const r = await sourceText(ctx, 'set -g font-size 18\nset -g theme slate-dark\nset -g font-size 30\n', 'qmux.conf');
  assert.equal(ctx.options['font-size'], 18);
  assert.equal(ctx.options.theme, 'slate-dark');
  assert.match(JSON.stringify(r), /qmux\.conf:3/);
  // What the hub broadcasts passes the interlock.
  assert.equal(interlockCheck({ t: 'options', options: { ...ctx.options }, bindings: {} }).ok, true);
  assert.equal(interlockCheck({ t: 'hello', options: defaultOptions({}) }).ok, true);
});

test('interlock: options carry only valid font-size / theme values and short plain values', () => {
  const ok = (options, extra = {}) => interlockCheck({ t: 'options', options, bindings: {}, ...extra }).ok;
  assert.equal(ok({}), true);
  assert.equal(ok({ 'font-size': 10, theme: 'high-contrast' }), true);
  assert.equal(ok({ 'font-size': 24, theme: 'paper-light' }), true);
  for (const fs of [9, 25, 14.5, '14', null, true, NaN, -1, [14], { v: 14 }]) assert.equal(ok({ 'font-size': fs }), false, String(fs));
  for (const th of ['red', 'Warm-Dark', '', 'warm-dark ', 'body{display:none}', 3, null, ['warm-dark'], { name: 'warm-dark' }]) {
    assert.equal(ok({ theme: th }), false, JSON.stringify(th));
  }
  assert.equal(ok({ prefix: 'C-b', mouse: 'on' }), true);
  assert.equal(ok({ x: 'y'.repeat(65) }), false, 'option values are short');
  assert.equal(ok({ x: `a ${JWT}` }), false, 'and never carry a secret');
  assert.equal(ok({ x: { nested: 1 } }), false);
  assert.equal(ok({}, { extra: 1 }), false, 'options is exactly { t, options, bindings }');
  assert.equal(interlockCheck({ t: 'options', options: 'warm-dark', bindings: {} }).ok, false);
  assert.equal(interlockCheck({ t: 'hello', options: { theme: 'neon' } }).ok, false, 'hello.options too');
  assert.equal(interlockCheck({ t: 'hello', options: { 'font-size': 99 } }).ok, false);
});

test('bind-key / unbind-key and the browser prefix handler', async () => {
  const ctx = fakeCtx();
  assert.equal((await run(ctx, 'bind K kill-window')).ok, true);
  assert.equal((await run(ctx, "bind-key -T prefix S send-keys 'git status' Enter")).ok, true);
  assert.equal(ctx.bindings.S, "send-keys 'git status' Enter");
  assert.equal((await run(ctx, 'bind Space select-layout tiled')).ok, true);
  assert.equal(ctx.bindings[' '], 'select-layout tiled');
  assert.equal((await run(ctx, 'unbind x')).ok, true);
  assert.equal(ctx.bindings.x, null);
  assert.match((await run(ctx, 'bind -T root a kill-pane')).error, /only the prefix table/);
  assert.match((await run(ctx, 'bind F1 kill-pane')).error, /bad key/);
  assert.match((await run(ctx, 'bind q split-window -z')).error, /unknown flag/);
  assert.match((await run(ctx, `bind q send-keys ${JWT}`)).error, /secret/);
  const h = new PrefixHandler('C-b', ctx.bindings);
  const key = (k) => { h.keydown({ key: 'b', ctrlKey: true }); return h.keydown({ key: k }); };
  assert.deepEqual(key('S'), { cmd: 'run', line: "send-keys 'git status' Enter" });
  assert.deepEqual(key('x'), { cmd: 'cancel' });
  assert.deepEqual(key(' '), { cmd: 'run', line: 'select-layout tiled' });
  assert.deepEqual(key('{'), { cmd: 'run', line: 'swap-pane -U' });
  assert.deepEqual(key(':'), { cmd: 'command-prompt' });
  await run(ctx, 'unbind -a');
  assert.deepEqual(ctx.bindings, {});
});

test('qmux.conf: bad lines are reported with their number, the rest still runs', async () => {
  const ctx = fakeCtx();
  const text = ['# qmux.conf', 'set -g base-index 1', 'set default-shell /bin/sh', '', 'bind K kill-window', 'run-shell "calc"',
    'rename-window "unterminated', 'select-layout even-vertical  # trailing comment'].join('\r\n');
  const r = await sourceText(ctx, text, 'qmux.conf');
  assert.equal(r.ran, 3);
  assert.deepEqual(r.errors.map((e) => e.split(': ')[0]), ['qmux.conf:3', 'qmux.conf:6', 'qmux.conf:7']);
  assert.equal(ctx.options['base-index'], 1);
  assert.equal(ctx.bindings.K, 'kill-window');
  assert.equal(L.currentWindow(ctx.layout()).layout, 'even-vertical');
});

test('source-file reads only allowed conf files and limits nesting', async () => {
  const ctx = fakeCtx();
  ctx.conf['extra.conf'] = 'set mouse off\nbogus\n';
  let r = await run(ctx, 'source-file extra.conf');
  assert.equal(r.ok, false);
  assert.match(r.error, /^extra\.conf:2: unknown command: bogus \(/);
  assert.equal(ctx.options.mouse, 'off');
  for (const bad of ['../config.json', 'C:\\Windows\\win.ini', '/etc/passwd', '..\\run\\tokens.json', 'tokens.json']) {
    r = await run(ctx, `source-file ${quoteWord(bad)}`);
    assert.equal(r.ok, false, bad);
    assert.match(r.error, /cannot read the file|refused/, bad);
  }
  assert.equal((await run(ctx, 'source -q missing.conf')).ok, true, '-q: a missing file is fine');
  assert.match((await run(ctx, 'source missing.conf')).error, /no such file/);
  ctx.conf['loop.conf'] = 'source-file loop.conf';
  r = await run(ctx, 'source loop.conf');
  assert.equal(r.ok, false);
  assert.match(r.error, /nested more than 4 deep/);
});

test('choose-tree: the tree as text for the CLI, an action for the browser', async () => {
  const ctx = fakeCtx({ hosts: { 2: 'mac' } });
  ctx.pane(2).title = `curl -H "Authorization: Bearer ${JWT}"`;
  ctx.options['base-index'] = 1;
  const r = await run(ctx, 'choose-tree');
  assert.equal(r.ok, true);
  assert.equal(r.action, 'choose-tree');
  assert.equal(r.mode, 's');
  assert.match(r.output, /^home \(general\) - 1 window \(current\)$/m);
  assert.match(r.output, /^ {2}1: .*\* \(2 panes\) @1$/m);
  assert.match(r.output, /^ {4}%1 \[PC\] sh running$/m);
  assert.match(r.output, /^ {4}%2 \[MAC\] .* running \(active\)$/m);
  assert.match(r.output, /^bb \(bugbounty\) - 0 windows$/m);
  assert.ok(!r.output.includes(JWT), 'pane titles are redacted');
  assert.equal((await run(ctx, 'choose-tree -w')).mode, 'w');
  assert.equal((await run(ctx, 'choose-tree -Zs')).mode, 's');
  assert.match((await run(ctx, 'choose-tree x')).error, /too many arguments/);
  // Plain commands carry no action; qmux.conf runs choose-tree without opening anything.
  assert.equal((await run(ctx, 'lsw')).action, undefined);
  assert.equal((await sourceText(ctx, 'choose-tree\n')).ok, true);
  assert.equal((await run(ctx, 'bind T choose-tree -w')).ok, true);
  assert.equal(ctx.bindings.T, 'choose-tree -w');
});

test('replies never carry a secret', async () => {
  const ctx = fakeCtx();
  ctx.pane(1).title = `curl ${JWT}`;
  for (const line of ['lsp', 'lsw', `rename-window ${JWT}`, 'lsw', `frob ${JWT}`, `${JWT}`]) {
    const r = await run(ctx, line);
    assert.ok(!JSON.stringify(r).includes(JWT), line);
  }
  const r = await execute(ctx, ['capture-pane', '-p']);
  assert.ok(!r.output.includes('BEGIN'));
  ctx.capture = async () => '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----';
  assert.doesNotMatch((await execute(ctx, ['capture-pane', '-p'])).output, /\nabc\n/);
  assert.equal((await execute(ctx, [])).ok, false);
  assert.equal((await execute(ctx, [1, 2])).ok, false);
});

// ---------------------------------------------------------------- stage 14: tmux navigation

// Window 0 (@1, home) = panes 1 | 2; window 1 (@2, home) = pane 3; window 2 (@3, bb) = pane 4.
// Window 0 is current, its active pane 2 (pane 1 is its last pane).
async function navCtx() {
  const ctx = fakeCtx({ n: 2 });
  for (const line of ['new-window', 'new-window -t bb', 'select-window -t 0']) assert.equal((await run(ctx, line)).ok, true, line);
  return ctx;
}
const cur = (ctx) => L.currentWindow(ctx.layout());

test('last-window and last-pane: toggle back and forth; a clear error when there is none', async () => {
  const ctx = await navCtx();
  assert.equal(cur(ctx).id, 1);
  let r = await run(ctx, 'last-window');
  assert.equal(r.ok, true, r.error);
  assert.equal(cur(ctx).id, 3, 'back to the window shown before select-window');
  await run(ctx, 'last');
  assert.equal(cur(ctx).id, 1, 'the alias, and twice is back');
  assert.equal(cur(ctx).active, 2);
  r = await run(ctx, 'last-pane');
  assert.equal(r.ok, true, r.error);
  assert.equal(cur(ctx).active, 1);
  await run(ctx, 'lastp');
  assert.equal(cur(ctx).active, 2);
  r = await run(ctx, 'last-pane -t 1');
  assert.equal(r.ok, false);
  assert.match(r.error, /no last pane in window 1/);
  const one = fakeCtx({ n: 1 });
  assert.match((await run(one, 'last-window')).error, /no last window/);
  assert.match((await run(one, 'select-window -t !')).error, /no last window/);
  assert.match((await run(fakeCtx({ n: 0 }), 'last-pane')).error, /no window open/);
  // ! names the last window; + / - count from the current one, wrapping.
  await run(ctx, 'select-window -t 1');
  await run(ctx, 'select-window -t !');
  assert.equal(cur(ctx).id, 1);
  await run(ctx, 'select-window -t -');
  assert.equal(cur(ctx).id, 3, '- from the first window wraps to the last');
  await run(ctx, 'select-window -t +2');
  assert.equal(cur(ctx).id, 2);
});

test('swap-window: indexes trade; the current index stays current unless -d keeps the window', async () => {
  const ctx = await navCtx();
  const order = () => ctx.layout().windows.map((w) => w.id);
  let r = await run(ctx, 'swap-window -t 2');
  assert.equal(r.ok, true, r.error);
  assert.equal(r.output, 'swapped windows 0 and 2');
  assert.deepEqual(order(), [3, 2, 1]);
  assert.equal(cur(ctx).id, 3, 'without -d: the window now at index 0 is shown');
  r = await run(ctx, 'swapw -d -t 1');
  assert.deepEqual(order(), [2, 3, 1]);
  assert.equal(cur(ctx).id, 3, '-d keeps the current window, at its new index');
  await run(ctx, 'swap-window -d -s 0 -t 2');
  assert.deepEqual(order(), [1, 3, 2]);
  assert.equal(cur(ctx).id, 2, '-d: the -s window is current at its new index');
  assert.match((await run(ctx, 'swap-window')).error, /same window/);
  assert.match((await run(ctx, 'swap-window -t 7')).error, /no window 7/);
  // tmux's idiom: move the current window one place left, the focus following it.
  await run(ctx, 'select-window -t @3');
  await run(ctx, 'swap-window -d -t -1');
  assert.deepEqual(order(), [3, 1, 2]);
  assert.equal(cur(ctx).id, 3);
});

test('move-window: base-index aware, windows shift, -d keeps the current window', async () => {
  const ctx = await navCtx();
  const order = () => ctx.layout().windows.map((w) => w.id);
  let r = await run(ctx, 'move-window -t 2');
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(order(), [2, 3, 1]);
  assert.equal(cur(ctx).id, 1);
  r = await run(ctx, 'movew -d -s @3 -t 0');
  assert.deepEqual(order(), [3, 2, 1]);
  assert.equal(cur(ctx).id, 1, '-d: the current window stays');
  await run(ctx, 'movew -s 0');
  assert.deepEqual(order(), [2, 1, 3], 'no -t: to the end');
  assert.equal(cur(ctx).id, 3, 'without -d the moved window becomes current');
  assert.match((await run(ctx, 'move-window -t 3')).error, /from 0 to 2/);
  await run(ctx, 'set -g base-index 1');
  assert.match((await run(ctx, 'move-window -t 0')).error, /from 1 to 3/);
  r = await run(ctx, 'move-window -t :1');
  assert.equal(r.output, 'window @3 is now window 1');
  assert.deepEqual(order(), [3, 2, 1]);
  assert.match((await run(ctx, 'movew -r')).output, /without gaps/);
});

test('switch-client: -n / -p cycle workspaces with windows, -l the last one, -t a named one', async () => {
  const ctx = await navCtx();
  ctx.workspaces.push({ id: 'empty', type: 'general' });
  let r = await run(ctx, 'switch-client -n');
  assert.equal(r.ok, true, r.error);
  assert.equal(cur(ctx).workspace, 'bb');
  assert.equal(r.output, 'workspace bb: window 2');
  await run(ctx, 'switchc -n');
  assert.equal(cur(ctx).id, 1, 'wraps to home, back to the very window it left');
  await run(ctx, 'switch-client -p');
  assert.equal(cur(ctx).workspace, 'bb');
  await run(ctx, 'switch-client -l');
  assert.equal(cur(ctx).workspace, 'home');
  await run(ctx, 'select-window -t 1');
  await run(ctx, 'switch-client -l');
  assert.equal(cur(ctx).workspace, 'bb', '-l remembers the workspace, not only the window');
  await run(ctx, 'switch-client -t home');
  assert.equal(cur(ctx).id, 2, 'the last window, which is in home');
  assert.match((await run(ctx, 'switch-client -t home')).output, /already in workspace home/);
  assert.match((await run(ctx, 'switch-client -t empty')).error, /has no windows \(new-window -t empty opens one\)/);
  assert.match((await run(ctx, 'switch-client -t nope')).error, /unknown workspace: nope/);
  assert.match((await run(ctx, 'switch-client')).error, /usage: switch-client/);
  const solo = fakeCtx({ n: 1 });
  assert.match((await run(solo, 'switch-client -n')).error, /only home has windows/);
  assert.match((await run(solo, 'switch-client -l')).error, /no last workspace/);
});

test('stage 14 keys: list-keys shows them and bind-key can take them over', async () => {
  const ctx = fakeCtx();
  const keys = (await run(ctx, 'list-keys')).output;
  for (const k of ['l', ';', ',', '&', '!']) assert.match(keys, new RegExp(`^prefix ${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} {12}`, 'm'), k);
  assert.match(keys, /^prefix \( \/ \) {6}/m);
  await run(ctx, 'bind l list-windows');
  assert.match((await run(ctx, 'list-keys')).output, /^prefix l {12}list-windows$/m);
  for (const name of ['last-window', 'last', 'last-pane', 'lastp', 'swap-window', 'swapw', 'move-window', 'movew', 'switch-client', 'switchc']) {
    assert.ok(commandNames().includes(name), name);
  }
});
