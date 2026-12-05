# WebSocket protocol

One WebSocket per client at `ws://127.0.0.1:<port>/ws`, authenticated like every other request
(token cookie or header, exact `Host`, own `Origin`). Control messages are JSON text frames;
terminal output is binary. Any request may carry a `req` value, which the reply echoes.

The browser never sends a command line: it picks a **profile** and a **workspace** defined in
`config.json`.

## Client -> hub

| Message | Fields | Effect |
| --- | --- | --- |
| `list` | `req?` | Reply `panes` |
| `spawn` | `profile?`, `workspace?`, `cols`, `rows`, `req?` | Start a pane. `cols` and `rows` are **required** so the PTY starts at the client's real size. Reply `spawned` or `error` |
| `input` | `pane`, `data` (string) | Keystrokes for a pane. Clears `needs_input` |
| `resize` | `pane`, `cols`, `rows` | **Mandatory** whenever the visible size changes; forwarded to ConPTY / the remote PTY. Clamped to 2..1000 |
| `kill` | `pane` | Terminate the process; the pane stays listed as `exited` |
| `close` | `pane` | Remove the pane (kills it first if still running) |
| `layout` | `layout` (see below) | Propose a new window / split layout. The hub keeps only well-formed parts that point at live panes (first occurrence of each pane wins, at most 100 kB) and broadcasts the result as `layout` to every client, the sender included |
| `ping` | `id` | Reply `pong` |

## Hub -> client

| Message | Fields |
| --- | --- |
| `hello` | `version`, `prefix`, `defaults {profile, workspace}`, `profiles [{id, host, label}]`, `workspaces [{id, type}]`, `panes [Pane]`, `layout`, `windowsPty` (`{backend: "conpty", buildNumber}` on a Windows hub, else `null`), `transport` (`"loopback"` or `"tailscale"`), `tunnel` (Tunnel, or `null` when `mac.tunnel` is off) |
| `snapshot` | `pane`, `cols`, `rows`, `data` - the pane's screen plus up to 5,000 lines of scrollback, serialized by the hub's headless xterm.js. Sent for every pane right after `hello` and when a lagging client catches up; output frames for that pane that arrived meanwhile follow it in order |
| `clients` | `n` (attached clients) |
| `panes` | `panes [Pane]` |
| `spawned` | `pane Pane` |
| `pane` | `pane Pane` - broadcast on every change (state, title, size, pid, exit) |
| `closed` | `pane` (id) - followed by a `layout` without that pane |
| `layout` | `layout` - the shared layout after any change |
| `tunnel` | `tunnel Tunnel` - broadcast when the reverse tunnel changes state |
| `error` | `message` |
| `pong` | `id` |

**Output** is a binary frame: `0x01` | pane id (u32, big endian) | raw terminal bytes.
All clients receive the output of all panes. A client that falls more than 8 MiB behind stops
receiving output; once its socket drains below 1 MiB it gets fresh snapshots instead of the backlog.

**Terminal queries** (cursor position, device attributes, mode and colour queries) are answered by the
hub's headless terminal only. Browser terminals swallow them, so a process gets one answer however
many clients are attached.

## Pane

```
{ id, host: "pc" | "mac", workspace, workspaceType: "general" | "bugbounty",
  profile, title, state: "running" | "idle" | "needs_input" | "reconnecting" | "exited",
  cols, rows, pid, exitCode, reconnects?, session? }
```

State rules: output within the last 2 s -> `running`; silence -> `idle`; a bell or an OSC 9 / OSC 777
notification -> `needs_input` until the next `input`; process gone -> `exited`. OSC 0 / OSC 2 set `title`.
Panes belong to the hub: they keep running when every client disconnects.

`[MAC]` panes (`host: "mac"`) are `ssh -tt` clients. When ssh exits with 255 (link lost) the pane goes to
`reconnecting`: `input` is dropped, `resize` is remembered, and a new ssh starts in the same pane after
1, 2, 4, 8, 15, then 30 s. Output sets it back to `running`. A try that does not stay up for 10 s counts
as failed; after 12 failed tries in a row the pane is `exited`. `reconnects` counts the drops. A pane of
a `persist: "tmux"` profile carries `session` (`"qmux-<id>"`), the tmux session it attaches to on the Mac;
`kill` and `close` end that session, a hub shutdown does not. Setup: [MAC.md](MAC.md).

## Tunnel

```
{ state: "connecting" | "up" | "down" | "stopped", restarts, lastError }
```

The reverse tunnel (`mac.tunnel: true`) is `ssh -N -R 127.0.0.1:<port>:127.0.0.1:<port> mac` with
`ExitOnForwardFailure=yes`. `up` means it has stayed up for 10 s. After an exit it restarts after
1, 2, 5, 10, then 30 s, without giving up; a run that was `up` starts again from 1 s.

## Layout

Windows and splits are shared by every client, like one tmux session. A client changes the layout
locally (split, zoom, select, drag a divider, rename) and sends the whole result; the hub sanitizes it
and broadcasts it back. Closing a pane prunes it on the hub, collapsing empty splits and windows.

```
{ windows: [Window], current: windowId | null, nextId }
Window = { id, name, workspace, root: Node, active: paneId, zoom: bool }
Node   = { pane: id } | { dir: "row" | "col", children: [Node], sizes: [fractions summing to 1] }
```

`row` places children side by side (tmux `%`), `col` stacks them (tmux `"`). A pane the layout does not
show yet (for example one started before the layout existed) is given a window of its own by the first
client that sees it in `hello`. The model lives in `public/layout.js`, used by both the hub and the browser.

## Sizes with several clients

A client asks for a pane size (`resize`) only after something on its own side changed the space the pane
has: the layout, the browser window, the drawer, a divider drag, zoom, `hello`, or the tab coming back to
the front. It never answers a `pane` size update with another `resize`, so two clients of different sizes
cannot resize each other forever; the client that acted last wins, as in tmux.

## Resizing under ConPTY

Every pane of a Windows hub runs inside ConPTY, an ssh client for a Mac pane included. When a pane grows,
ConPTY sends `CSI 8;rows;cols t` and repaints its own view from the top (`CSI H` + each line + `CSI K`).
A terminal that pulled scrollback lines into the view while growing (the xterm.js default) would see them
overwritten: zooming 23 -> 48 -> 23 rows lost 25 lines. The hub's headless screens and every browser
terminal therefore run with xterm.js `windowsPty` set from `hello`, so growing adds blank rows at the
bottom instead. Regression: `test/zoom-scrollback.test.js` (a recorded repaint everywhere, real ConPTY on Windows).
