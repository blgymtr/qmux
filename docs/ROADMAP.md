# Roadmap

qmux is built in small stages. Each stage ends with tests, a commit and a push.
The full feature list is in [DESIGN.md](DESIGN.md).

| Stage | Scope | State |
| --- | --- | --- |
| 1 | Repository, secure hub (token, Host/Origin checks, `QMUX_TOKEN`), hand-written WebSocket, security tests, launcher | done |
| 2 | ConPTY bridge (Python ctypes, stdlib only): real PowerShell / cmd / Git Bash processes owned by the hub, resize, clean shutdown | next |
| 3 | Shared VT emulator (hub and browser run the same module); snapshot + 5,000-line ring buffer on reconnect; DSR/DA answered once by the hub | |
| 4 | Core UI: windows, panes, splits, `[PC]`/`[MAC]` labels, zoom, prefix keys, `/` search, copy mode, detach/reattach, look and feel | |
| 5 | Mac: shell pane over `ssh -tt`; transport modes `loopback` + SSH tunnel and `tailscale`; auto-reconnect; "after Mac reset" notes | |
| 6 | Target and scope bar: `targets/<target>/` working directories, `scope.js` lock, status of Mac / Burp / local AI; redaction module | |
| 7 | Quiet Burp feed pane with actions: `bola_diff.js`, Repeater, save as evidence | |
| 8 | Signals pane (`signalListener.js`), `Ctrl+Shift+S` evidence snapshot, Mac -> PC `shortlist.json` hand-off | |

## Decisions

- **Node, not Rust.** The VT emulator must run identically in the hub and in the browser; one JavaScript
  module gives that for free. Rust would need crates from crates.io (the project allows no downloads) and a
  second emulator or a WebAssembly build. Terminal throughput is bounded by the network and browser rendering,
  not by the hub language.
- **Own emulator, not xterm.js.** xterm.js would have to be downloaded; an in-house emulator also lets the hub
  keep the authoritative screen for reconnects.
- **ConPTY through a Python bridge.** Node has no ConPTY binding without native npm packages; Python's
  `ctypes` reaches `CreatePseudoConsole` with the standard library only.
- **Loopback by default, Tailscale optional.** Loopback plus an SSH tunnel needs nothing new on the Mac;
  Tailscale mode trades that for a direct, roaming-proof link. Neither exposes the LAN.
