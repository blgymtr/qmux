# qmux design

qmux is a general-purpose terminal multiplexer for one person working across a Windows PC and a Mac.
Bug bounty work is its first-class use case, not its only one: the bug bounty features are modules on
top of a plain, fast, tmux-like core.

## 1. Security and OPSEC (locked from day one)

- **Network lock.** Never bind to `0.0.0.0`. Two supported modes:
  - `loopback` (default): bind `127.0.0.1`; the Mac reaches the hub through an SSH reverse tunnel.
  - `tailscale`: bind the PC's Tailscale address (`100.x.y.z`) plus loopback, so the Mac connects
    directly over the tailnet and survives Wi-Fi changes without a tunnel script.
  The allowed `Host` and `Origin` values follow the active mode exactly.
- **One pre-shared key.** `QMUX_TOKEN` (env, 32+ URL-safe characters) or a random token per start.
  No login screen, no user database, no OAuth. Token, `Host` and `Origin` are checked on every
  HTTP and WebSocket request (done in stage 1).
- **Redaction by default.** Values of `Authorization`, `Cookie`, `Set-Cookie`, `X-Api-Key` and similar
  headers are masked in the Burp feed, in evidence files and in screenshots of the UI. One key toggles
  the mask for the current view only; files on disk stay redacted unless asked otherwise.
- **One-way identity rule.** Files holding tokens or cookies stay on the PC. Mac panes run
  session-less work (recon, JS analysis, local AI triage). qmux never copies secrets to the Mac;
  automatic sync only flows Mac -> PC.

## 2. tmux core across two machines

- **Persistent PTYs.** Processes live in the hub, not in the browser. Closing the Mac lid or losing
  Wi-Fi never kills a running scan. On reconnect the client gets a snapshot (screen plus the last
  5,000 lines of scrollback) and then the live stream.
- **Machine labels.** Every pane header shows `[PC]` or `[MAC]` in a distinct colour, so a command is
  never typed on the wrong machine.
- **Full-screen TUIs.** Agents such as Claude Code and OpenCode run inside panes, so the terminal must
  be a complete xterm implementation: the browser uses **xterm.js** (+ fit addon), the hub keeps the
  authoritative screen with **@xterm/headless** + **@xterm/addon-serialize** for reconnect snapshots.
- **Pane model.** Every pane carries, from the first version on:
  `id`, `host` (`pc` | `mac`), `workspace`, `title`, `state` (`running` | `idle` | `needs_input` | `exited`),
  `cols`, `rows`, `profile`. State rules: output in the last 2 s = `running`; silence = `idle`;
  a bell or a desktop-notification escape (OSC 9 / OSC 777) = `needs_input` until the next keystroke;
  process gone = `exited` (with exit code).
- **Size sync.** `resize(cols, rows)` is a mandatory protocol message; the hub forwards it to
  ConPTY / the remote PTY before any client renders at the new size. See [PROTOCOL.md](PROTOCOL.md).
- **Keyboard first.** Prefix `Ctrl+B`; split `%` / `"`; move with arrows; zoom `z`; kill `x`;
  windows `c` `n` `p`; detach `d`; copy mode `[`; search inside a pane `/`; copy a selection in one move.

## 3. Bug bounty layer

1. **Target and scope bar** (one line, top):
   `TARGET: acme | SCOPE: LOCKED | RPS: 4/s | MAC: UP | BURP: 8080 | LOCAL-AI: UP`.
   Switching target opens new panes in `targets/<target>/` and activates that target's scope lock
   (cyber-base `app/lib/scope.js`).
2. **Quiet Burp feed.** Only in-scope requests (checked with `scope.js`); static files (`.css`, `.png`,
   `.woff`, ...) dropped; JSON APIs, `POST/PUT/PATCH/DELETE` and `401/403/5xx` highlighted.
   Fed from the existing `app/lib/burp_bridge.js` / Burp MCP, never from a proxy of our own.
   Actions on the selected request: send to `bola_diff.js` (account A / B / unauthenticated),
   send to Burp Repeater, save as evidence.
3. **Signals pane.** Output of every pane (PC and Mac) also passes through
   `app/lib/signalListener.js`. Hits such as `secret-leak`, `CORS`, `GraphQL introspection`,
   `cloud-bucket`, `500` or `LIKELY_BOLA` are pinned in a separate pane instead of scrolling away.
4. **One-key evidence snapshot.** `Ctrl+Shift+S` saves the current pane output with a timestamp to
   `targets/<target>/findings/evidence/`, redacted by default.
5. **Mac -> PC hand-off.** When Mac recon and local AI triage write `shortlist.json`, qmux copies it
   to `targets/<target>/recon/` on the PC and raises a notification.

## 4. Look and feel

Inspired by modern agent workspaces, not copied from any of them: warm dark background with an
amber accent, a left sidebar for workspaces, sessions and windows, panes as rounded cards with a header
(machine label, title, state dot, zoom / split / close). The tmux status line stays as a slim footer.
Chrome is calm; no dashboards or decorative charts.

**Dual-mode right drawer.** qmux is one terminal for everyday software work and for bug bounty.
Every workspace has a `type`, and the right drawer shows the tabs of that type:

| Workspace type | Drawer tabs |
| --- | --- |
| `general` | `Preview` (a local dev server page), `Git Diff` (working tree of the workspace) |
| `bugbounty` | `Burp` (quiet feed), `Signals`, `Scope` |

## 5. Out of scope (on purpose)

- No database (Postgres, Mongo, Redis): plain files under `targets/` plus JSONL logs.
- No users, roles or memberships: one pre-shared key.
- No HTTP proxy of our own: Burp already does that.
- No statistics screens.
- No package manager at run time: nothing is downloaded by qmux or by an agent. The only third-party
  code is xterm.js (MIT), vendored into `vendor/xterm/` by the owner. The WebSocket server and the
  ConPTY bridge are written in-house (Node, Python standard library).

## 6. Vendored xterm.js layout

Files expected under `vendor/xterm/` (each package's `LICENSE` kept next to it):

| Package | Files |
| --- | --- |
| `@xterm/xterm` | `lib/xterm.js`, `css/xterm.css` |
| `@xterm/addon-fit` | `lib/addon-fit.js` |
| `@xterm/addon-search` | `lib/addon-search.js` (pane search `/`) |
| `@xterm/addon-unicode11` | `lib/addon-unicode11.js` (wide characters and emoji in TUIs) |
| `@xterm/headless` | `lib-headless/xterm-headless.js` (hub-side screen) |
| `@xterm/addon-serialize` | `lib/addon-serialize.js` (snapshots for reconnect) |

Keep the same directory names as in the npm packages, e.g. `vendor/xterm/xterm/lib/xterm.js`,
`vendor/xterm/addon-fit/lib/addon-fit.js`, and use one matching release line for all of them.
