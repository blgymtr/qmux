# Roadmap

qmux is built in small stages. Each stage ends with tests, a commit and a push.

| Stage | Scope | State |
| --- | --- | --- |
| 1 | Repository, secure hub (token, Host/Origin checks), hand-written WebSocket, security tests, launcher | done |
| 2 | ConPTY bridge (Python ctypes, stdlib only): a real PowerShell process with resize and clean shutdown | next |
| 3 | Shared VT emulator (hub and browser run the same module), snapshot + raw stream, DSR/DA answered once by the hub | |
| 4 | tmux UI: windows, panes, splits, prefix keys, status bar, copy/scroll mode, detach/reattach | |
| 5 | Mac: shell pane over `ssh -tt`, reverse tunnel script with auto-reconnect, "after Mac reset" notes | |
| 6 | Bug bounty layer: Burp log pane, cyber-base recon and findings panes, preset layout, scrollback search, persistence | |

## Decisions

- **Node, not Rust.** The VT emulator must run identically in the hub and in the browser; one JavaScript
  module gives that for free. Rust would need crates from crates.io (the project allows no downloads) and a
  second emulator or a WebAssembly build. Terminal throughput is bounded by the network and browser rendering,
  not by the hub language.
- **ConPTY through a Python bridge.** Node has no ConPTY binding without native npm packages; Python's
  `ctypes` reaches `CreatePseudoConsole` with the standard library only.
- **Mac as a thin client.** The Mac will be reset; nothing is installed there.
