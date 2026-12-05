// The shipped config.json: valid for every rule the hub applies, and free of personal data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { bindAddresses, paneSshArgs, tunnelSshArgs, checkPersist } from '../src/remote.js';

const raw = fs.readFileSync(new URL('../config.json', import.meta.url), 'utf8');
const config = JSON.parse(raw);

test('config: loopback transport by default, mac target is a plain ssh alias, tunnel off', () => {
  assert.equal(config.transport, 'loopback');
  assert.equal(config.tailscaleAddress, '');
  assert.deepEqual(bindAddresses(config, {}), ['127.0.0.1']);
  assert.match(config.mac.target, /^[a-z][a-z0-9-]*$/, 'an alias from ~/.ssh/config, not user@host');
  assert.equal(config.mac.tunnel, false);
  tunnelSshArgs(config.mac, config.port);
});

test('config: every profile and workspace builds a valid command', () => {
  assert.ok(Object.hasOwn(config.profiles, config.defaultProfile));
  assert.ok(Object.hasOwn(config.workspaces, config.defaultWorkspace));
  const mac = Object.entries(config.profiles).filter(([, p]) => p.host === 'mac');
  assert.ok(mac.length >= 2);
  for (const [id, p] of mac) {
    assert.equal(p.command, undefined, id);
    for (const ws of Object.values(config.workspaces)) {
      const session = checkPersist(p.persist) ? 'qmux-1' : undefined;
      paneSshArgs(config.mac, { remote: p.remote, macCwd: ws.macCwd, session });
    }
  }
  assert.ok(mac.some(([, p]) => p.persist === 'tmux'));
});

test('config: shortlist hand-off polling is off by default (manual Sync only)', () => {
  assert.deepEqual(config.shortlist, { pollMs: 0 });
});

test('config: ASCII only, no addresses, users or keys', () => {
  assert.match(raw, /^[\x09\x0a\x0d\x20-\x7e]*$/);
  assert.doesNotMatch(raw.replaceAll('127.0.0.1', ''), /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/, 'loopback only');
  assert.doesNotMatch(raw, /@|\/Users\/|identityFile|BEGIN|token/i);
});
