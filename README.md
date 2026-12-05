# qmux

A tmux-style shared terminal for a Windows PC and a Mac: a general-purpose multiplexer with a
first-class bug bounty layer (target and scope bar, quiet Burp feed, signals, evidence snapshots).
See [docs/DESIGN.md](docs/DESIGN.md).

The hub runs on the PC. Both machines attach to the same live session from a browser:
the PC locally, the Mac through an SSH reverse tunnel or Tailscale. Shells, Burp output and recon
output sit side by side in panes, and either machine can type into them.

> Status: **stage 5 of 8** - real shells in the browser through xterm.js, panes that outlive the browser,
> windows and splits shared by every client, tmux keys (`Ctrl+B`), search, copy mode and detach
> ([docs/PROTOCOL.md](docs/PROTOCOL.md)). `[MAC]` panes over ssh that reconnect in place, optional tmux
> persistence, reverse tunnel or Tailscale for the Mac's browser ([docs/MAC.md](docs/MAC.md)).
> Next: target and scope bar. See [docs/ROADMAP.md](docs/ROADMAP.md).

Third-party code: [xterm.js](https://github.com/xtermjs/xterm.js) 6.0 and addons (MIT), vendored in
`vendor/xterm/` with their licenses; versions in `vendor/xterm/VERSIONS.txt`.

## Design goals

- **Nothing to install.** Plain Node.js on the PC, no npm packages. The Mac only needs Safari and Remote Login.
- **Loopback only.** The hub binds to `127.0.0.1`. The Mac reaches it through `ssh -R`, never over the LAN.
- **Every request is authenticated.** A random token per hub start, checked on every HTTP and WebSocket
  request, plus strict `Host` and `Origin` checks against DNS rebinding and cross-site WebSocket hijacking.
- **tmux muscle memory.** Sessions, windows and panes; prefix `Ctrl+B`; `%`, `"`, `c`, `n`, `p`, `z`, `x`, `d`, `[`.

## Quick start (PC)

Requirements: Windows 10/11 and Node.js 20 or newer.

```
qmux.cmd
```

The launcher starts the hub on `127.0.0.1:7777`, prints a token URL and opens it in the default
browser. The token is exchanged for an `HttpOnly`, `SameSite=Strict` cookie on first load and removed
from the address bar. Running the launcher again while a hub is up reopens the existing session.

Options: `--port N`, `--no-open`, `--run-dir DIR`.

To keep the same token across restarts (handy when the Mac reconnects), set a pre-shared key of at
least 32 URL-safe characters before starting: `set QMUX_TOKEN=...`.

For the Mac (ssh key, alias, tunnel or Tailscale, tmux, and the after-reset checklist) see
[docs/MAC.md](docs/MAC.md).

## Using it

The page has three columns: workspaces, windows and panes on the left; the panes of the current window
as cards in the middle; a drawer on the right whose tabs follow the workspace type (`general`: Preview,
Git Diff; `bugbounty`: Burp, Signals, Scope). Drag the line between two cards to resize them.
Windows and splits are shared: a split made on the PC shows up on the Mac.

Press `Ctrl+B`, let go, then one key (`PREFIX` lights up in the status line):

| Key | Action |
| --- | --- |
| `%` / `"` | Split left / right, top / bottom |
| arrows, `o` | Move to the pane in that direction / the next pane |
| `z` | Zoom the pane in and out |
| `x` | Close the pane (answer `y`) |
| `c`, `n`, `p`, `0`-`9` | New window, next, previous, go to window |
| `/` | Search the pane: `Enter` next, `Shift+Enter` previous, `Esc` closes |
| `[` | Copy mode: arrows or `j`/`k`, `PgUp`/`PgDn`, `g`/`G`, drag to select, `y` copies, `q` leaves |
| `d` | Detach this page; panes keep running, `Enter` attaches again |
| `?` | Key help |
| `Ctrl+B` | Send `Ctrl+B` to the program |

Selecting text with the mouse copies it at once. `Ctrl+Shift+C` and `Ctrl+Shift+V` copy and paste.

## Tests

```
npm test
```

The security suite checks that requests without a token, with a wrong token, from a foreign `Host`
or from a foreign `Origin` are rejected, over both HTTP and WebSocket, and that the hub listens on
loopback only.

## Layout

| Path | Purpose |
| --- | --- |
| `src/server.js` | Hub entry point: HTTP, static files, WebSocket upgrade |
| `src/security.js` | Token, `Host`/`Origin` checks, security headers |
| `src/ws.js` | Minimal RFC 6455 WebSocket server |
| `src/panes.js` | Pane registry: metadata, state rules, title and notification scanning, `[MAC]` reconnects |
| `src/remote.js` | ssh command lines for `[MAC]` panes, tmux and the tunnel; transport bind rules |
| `src/tunnel.js` | Reverse-tunnel supervisor (`mac.tunnel`) |
| `src/pty.js` | Node side of the ConPTY bridge |
| `src/screen.js` | Hub-side screen per pane (headless xterm.js): snapshots and query answers |
| `bridge/conpty.py` | Windows pseudo console bridge (Python `ctypes`, standard library only) |
| `config.json` | Port, transport, prefix, `mac` (ssh alias, tunnel), profiles (`pwsh`, `cmd`, `bash`, `zsh`, `zsh-tmux`) and workspaces (`general`, `bugbounty`, with `macCwd`) |
| `public/layout.js` | Window and split model shared by the hub and the browser |
| `public/keys.js` | Prefix and copy-mode keys |
| `public/ui.js`, `public/app.js` | Browser client: helpers and the page itself |
| `public/theme.css` | Look and feel |
| `test/` | Node test runner suites |
| `docs/` | Roadmap, protocol, design and Mac setup ([MAC.md](docs/MAC.md)) |

## Security notes

- The token lives in `run/hub.json` (git-ignored) and changes on every hub start.
- Content Security Policy forbids inline scripts, framing and foreign connections.
- The hub binds to `127.0.0.1`, plus the PC's Tailscale address in tailscale mode; anything else
  (`0.0.0.0`, a LAN address) is refused before listening.
- Do not expose the port with `GatewayPorts`; the tunnel must stay loopback-to-loopback.
- ssh to the Mac uses keys only and known hosts only, and forwards nothing to the Mac.
