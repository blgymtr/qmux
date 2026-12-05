// Test doubles shared by several test files (not a test file itself).
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

// A fake child_process.spawn. plan (or plan()) = { chunks: [Buffer], err: string, code: number, hang: bool }:
// prints chunks on stdout and err on stderr, then closes with code; hang never closes on its own.
export function fakeSpawn(plan) {
  const calls = [];
  const spawn = (exe, args, opts) => {
    const p = typeof plan === 'function' ? plan() : plan;
    calls.push({ exe, args, opts });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => { child.killed = true; setImmediate(() => child.emit('close', null)); };
    if (!p.hang) {
      setImmediate(() => {
        for (const c of p.chunks || []) child.stdout.write(c);
        if (p.err) child.stderr.write(p.err);
        child.stdout.end();
        child.stderr.end();
        setTimeout(() => { if (!child.killed) child.emit('close', p.code ?? 0); }, 5);
      });
    }
    return child;
  };
  return { spawn, calls };
}
