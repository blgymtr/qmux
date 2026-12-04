# qmux

A tmux-style shared terminal for a Windows PC and a Mac: a general-purpose multiplexer with a
first-class bug bounty layer (target and scope bar, quiet Burp feed, signals, evidence snapshots).
See [docs/DESIGN.md](docs/DESIGN.md).

The hub runs on the PC. Both machines attach to the same live session from a browser:
the PC locally, the Mac through an SSH reverse tunnel. Shells, Burp output and recon
output sit side by side in panes, and either machine can type into them.

> Status: **stage 3 of 8** - real shells in the browser through xterm.js, panes that outlive the browser,
> screen and scrollback restored on reconnect ([docs/PROTOCOL.md](docs/PROTOCOL.md)). Splits and tmux keys
> arrive in stage 4. See [docs/ROADMAP.md](docs/ROADMAP.md).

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
| `src/panes.js` | Pane registry: metadata, state rules, title and notification scanning |
| `src/pty.js` | Node side of the ConPTY bridge |
| `src/screen.js` | Hub-side screen per pane (headless xterm.js): snapshots and query answers |
| `bridge/conpty.py` | Windows pseudo console bridge (Python `ctypes`, standard library only) |
| `config.json` | Port, prefix, profiles (`pwsh`, `cmd`, `bash`) and workspaces (`general`, `bugbounty`) |
| `public/` | Browser client |
| `test/` | Node test runner suites |
| `docs/` | Roadmap and setup notes |

## Security notes

- The token lives in `run/hub.json` (git-ignored) and changes on every hub start.
- Content Security Policy forbids inline scripts, framing and foreign connections.
- Do not expose the port with `GatewayPorts` or a `0.0.0.0` bind; the tunnel must stay loopback-to-loopback.
