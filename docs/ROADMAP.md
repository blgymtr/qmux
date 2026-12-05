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
| 6 | Target and scope bar: `targets/<target>/` working directories, `scope.js` lock, status of Mac / Burp / local AI; redaction module | next |
| 7 | Quiet Burp feed pane with actions: `bola_diff.js`, Repeater, save as evidence | |
| 8 | Signals pane (`signalListener.js`), `Ctrl+Shift+S` evidence snapshot, Mac -> PC `shortlist.json` hand-off | |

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
