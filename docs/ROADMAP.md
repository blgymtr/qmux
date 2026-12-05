# Roadmap

qmux is built in small stages. Each stage ends with tests, a commit and a push.
The full feature list is in [DESIGN.md](DESIGN.md).

| Stage | Scope | State |
| --- | --- | --- |
| 1 | Repository, secure hub (token, Host/Origin checks, `QMUX_TOKEN`), hand-written WebSocket, security tests, launcher | done |
| 2 | ConPTY bridge (Python ctypes, stdlib only): real PowerShell / cmd / Git Bash processes owned by the hub; pane model (`host`, `workspace`, `title`, `state`); WebSocket pane protocol with mandatory `resize` ([PROTOCOL.md](PROTOCOL.md)); clean shutdown | done |
| 3 | xterm.js in the browser (vendored), @xterm/headless + serialize in the hub; snapshot + 5,000-line scrollback on reconnect; terminal queries answered once by the hub; browser client with pane tabs | done |
| 4 | Core UI: windows, panes, splits, `[PC]`/`[MAC]` labels, zoom, prefix keys, `/` search, copy mode, detach/reattach, look and feel: three-column client (sidebar, split stage with draggable dividers, drawer by workspace type), shared layout in the hub | done |
| 5 | Mac: `[MAC]` panes over `ssh -tt` that reconnect in place; optional tmux persistence; transport modes `loopback` + reverse-tunnel supervisor and `tailscale` (loopback + Tailscale address, never a wildcard); setup and "after Mac reset" notes ([MAC.md](MAC.md)) | done |
| 6 | Target and scope bar (bugbounty workspaces only; general workspaces keep the full height): target picker over cyber-base's `targets/<target>/`, panes opened in the target folder with `QMUX_TARGET` / `QMUX_MAX_RPS`, Scope tab with cyber-base's `scope.js` host check, loopback status of Mac / Burp / Burp MCP / cyber-base / local AI; redaction module; leak interlock on `hello` / `status` / `target` | done |
| 7 | Quiet Burp feed (bugbounty workspaces only): loopback Burp MCP client, in-scope / non-static / de-duplicated feed with 4xx-5xx and auth flags, masked header lines and redacted bodies; actions on the selected request -- send to Repeater, save as evidence under `findings/evidence/` (redacted), BOLA diff via cyber-base's `bola_diff.auditEndpoint` with the target's `scope.txt` / `headers.json` / `tokens.json` (A/B tokens never reach the browser; disabled when `rules.md` is manual-only); interlock extended to `burp` and `bola` | done |
| 8 | Signals tab (bugbounty workspaces only): cyber-base's `signalListener.js` over the ANSI-stripped output of every bugbounty pane (`[PC]` and `[MAC]`) plus `LIKELY_BOLA` / `UNAUTH_ACCESS` BOLA diff hits, masked lines, priority order, unread badge, click a row to show its pane; `Ctrl+Shift+S` redacted plain-text pane capture into `findings/evidence/` (or the run dir); one-way Mac -> PC `shortlist.json` hand-off (strict read-only ssh, 2 MB, JSON, atomic write only on change, manual "Sync shortlist" plus optional `shortlist.pollMs`); interlock extended to `signals` / `captured` / `shortlist` and direct replies | done |
| 9 | General workspace and BridgeMind core, so the general side is as strong as the bug bounty side: a working `Preview` drawer tab (live preview of any `localhost:<port>` with a port picker); a working `Git Diff` drawer tab (live `git status` / `git diff` of the active workspace folder); add a workspace from the sidebar on the spot (`general` or `bugbounty`, with a PC and a Mac folder); Send-to-Pane between panes (output or selection from a `[MAC]` agent to a `[PC]` agent and back). Built as: `Preview` tab (`http://127.0.0.1:<port>` / `http://localhost:<port>` only, port 1024-65535, never qmux's own port or 8080 / 9876; CSP `frame-src` opens loopback only, `frame-ancestors 'none'` kept; credentialless, sandboxed iframe); read-only `Git Diff` tab (`execFile` git, no shell, repo settings that start programs off, masked by `redact.js`, secret files never diffed, interlock-guarded); `+ Workspace` add / remove kept in `run/workspaces.json` and merged with `config.json` at start; `send-to-pane` with Execute off by default and a secret prompt for `[MAC]` targets | done |
| 10 | tmux command engine: `Ctrl+B :` command prompt with tmux-style commands (`split-window`, `select-pane`, `rename-window`, `kill-pane`, `send-keys`, ...), a `qmux` CLI that talks to the running hub, and a `qmux.conf` for key bindings and options | next |
| 11 | tmux power features: `choose-tree`, vi copy mode with paste buffers, `synchronize-panes`, `display-popup`, `pipe-pane`, `monitor-activity` / `monitor-silence` | planned |
| 12 | More hosts: `hosts[]` in the config (`[PC]`, `[MAC]`, `[VM]`, `[VPS]`) with a badge colour each, tmux persistence and auto-reconnect for every remote host | planned |

## Decisions

- **Node, not Rust.** The VT emulator must run identically in the hub and in the browser; one JavaScript
  module gives that for free. Rust would need crates from crates.io (the project allows no downloads) and a
  second emulator or a WebAssembly build. Terminal throughput is bounded by the network and browser rendering,
  not by the hub language.
- **xterm.js, vendored by the owner.** Full-screen TUI agents (Claude Code, OpenCode) need a complete,
  battle-tested emulator. The owner adds the files; agents never download them. The hub runs the headless
  build of the same emulator so reconnect snapshots match what the browser would have drawn.
- **ConPTY through a Python bridge.** Node has no ConPTY binding without native npm packages; Python's
  `ctypes` reaches `CreatePseudoConsole` with the standard library only.
- **Loopback by default, Tailscale optional.** Loopback plus an SSH tunnel needs nothing new on the Mac;
  Tailscale mode trades that for a direct, roaming-proof link. Neither exposes the LAN.
