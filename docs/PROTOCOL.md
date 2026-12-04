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
| `ping` | `id` | Reply `pong` |

## Hub -> client

| Message | Fields |
| --- | --- |
| `hello` | `version`, `prefix`, `defaults {profile, workspace}`, `profiles [{id, host, label}]`, `workspaces [{id, type}]`, `panes [Pane]` |
| `snapshot` | `pane`, `cols`, `rows`, `data` - the pane's screen plus up to 5,000 lines of scrollback, serialized by the hub's headless xterm.js. Sent for every pane right after `hello` and when a lagging client catches up; output frames for that pane that arrived meanwhile follow it in order |
| `clients` | `n` (attached clients) |
| `panes` | `panes [Pane]` |
| `spawned` | `pane Pane` |
| `pane` | `pane Pane` - broadcast on every change (state, title, size, pid, exit) |
| `closed` | `pane` (id) |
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
  profile, title, state: "running" | "idle" | "needs_input" | "exited",
  cols, rows, pid, exitCode }
```

State rules: output within the last 2 s -> `running`; silence -> `idle`; a bell or an OSC 9 / OSC 777
notification -> `needs_input` until the next `input`; process gone -> `exited`. OSC 0 / OSC 2 set `title`.
Panes belong to the hub: they keep running when every client disconnects.
