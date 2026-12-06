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
| `input` | `pane`, `data` (string) | Keystrokes for a pane. Clears `needs_input`. In a synchronized window (`sync: true`) every live pane of the window gets them |
| `resize` | `pane`, `cols`, `rows` | **Mandatory** whenever the visible size changes; forwarded to ConPTY / the remote PTY. Clamped to 2..1000 |
| `kill` | `pane` | Terminate the process; the pane stays listed as `exited` |
| `close` | `pane` | Remove the pane (kills it first if still running). For the popup pane this also closes the popup (broadcast `popup` with `popup: null`); the browser sends it on prefix Esc / x / P and the popup's close button |
| `layout` | `layout` (see below) | Propose a new window / split layout. The hub keeps only well-formed parts that point at live panes (first occurrence of each pane wins, at most 100 kB) and broadcasts the result as `layout` to every client, the sender included |
| `target` | `name` (`""` clears) | Make a folder under the targets folder the active target. Unknown names are refused with `error`. Broadcast `target` |
| `scope-check` | `target`, `host` (host or URL, at most 300 characters), `req?` | Reply `scope-result` |
| `burp-watch` | `on` (bool) | Start / stop the quiet Burp feed. A client sends `on:true` only while the Burp tab is open in a bugbounty workspace. The hub polls only while at least one client watches **and** a target is active |
| `burp-repeater` | `sig`, `req?` | Send the request with that signature to Burp Repeater (`create_repeater_tab`). Reply `burp-action` |
| `burp-evidence` | `sig`, `req?` | Save the request/response (redacted) under `targets/<target>/findings/evidence/`. Reply `burp-action` |
| `burp-bola` | `sig` (or `method`, `url`, `body`), `req?` | Run a BOLA diff for the request. Reply `bola`. Refused when `rules.md` is manual-only or `tokens.json` is missing |
| `signals-clear` | - | Empty the signals board. Broadcast `signals` with `reset: true` |
| `capture` | `pane` | Save the pane (screen plus up to 2,000 lines of scrollback, plain text, redacted) to disk. Reply `captured`. The browser sends it on `Ctrl+Shift+S` for the active pane |
| `shortlist-sync` | - | Copy the active target's `shortlist.json` from the Mac (one way). Reply `shortlist`, or a broadcast `shortlist` when the file changed |
| `git-status` | `workspace`, `req?` | Stage 9, `general` workspaces only: read-only `git status` in the workspace's PC folder. Reply `gitstatus` |
| `git-diff` | `workspace`, `file` (a name from `gitstatus`), `req?` | Staged and unstaged diff of that file, masked. Reply `gitdiff` |
| `workspace-add` | `name` (`[a-z0-9_-]{1,32}`), `type` (`general` / `bugbounty`), `cwd` (existing PC folder: full path or `~`, no UNC), `macCwd?` (`~`, `~/...` or `/...`), `hostCwds?` (stage 12: `{ <remote host id>: folder }`, each `~`, `~/...` or `/...` without `..`; only defined remote hosts, never `pc`; empty folders are dropped), `req?` | Save to `run/workspaces.json` (never `config.json`). Reply `wsresult`; broadcast `workspaces` |
| `workspace-remove` | `name`, `req?` | Only a runtime workspace that is not the default and has no panes. Reply `wsresult`; broadcast `workspaces` |
| `send-to-pane` | `pane`, `text` (at most 16 kB), `execute?` (only `true` presses Enter), `mode?` (`masked` / `raw`), `req?` | Write the text to another pane. Control characters are dropped; without `execute` line breaks never run a line (bracketed paste when the program asked for it, else spaces). A remote target (any host but `pc`: `[MAC]`, `[VM]`, `[VPS]`, ...) whose text `redact.js` would mask gets nothing until `mode` is given. Reply `sent`. Stage 13: the browser also sends it (with a `req`, no `execute`) for a `Ctrl+Shift+V` clipboard paste that reaches a remote pane, see Clipboard paste |
| `cmd` | `line` (one command line, at most 4,096 characters) or `argv [string]`, `req?` | Stage 10: run a tmux-style command with the shared engine (`src/commands.js`), as `Ctrl+B :` does. Reply `cmd-result`; changes it makes go out as the usual broadcasts (`layout`, `options`, `pane`, ...) |
| `preview` | `pane` (an integer pane id), `req?` | Stage 11, choose-tree: the pane's current screen as masked plain text. Reply `preview`. Unknown panes are refused; one request per client every 150 ms at most (a faster one gets `limited: true`) |
| `buffer-set` | `text` (a string, at most 64 kB of UTF-8 after cleaning), `req?` | Stage 11: keep the text as a new paste buffer (copy mode's `y` / `Enter`, a mouse selection in copy mode, `Ctrl+Shift+C`). Control characters other than tab and line breaks are dropped. Reply `buffer-saved`; broadcast `buffers` |
| `buffer-paste` | `pane`, `name?` (default: the newest buffer), `mode?` (`masked` / `raw`), `delete?` (only `true` deletes the buffer after the paste), `req?` | Stage 11: write a paste buffer into the pane like `send-to-pane` without `execute` (no Enter; bracketed paste when the program asked for it, else line breaks become spaces). A remote pane and a buffer `redact.js` would mask: nothing is written until `mode` is given. Reply `sent` |
| `ping` | `id` | Reply `pong` |

## Hub -> client

| Message | Fields |
| --- | --- |
| `hello` | `version`, `prefix`, `defaults {profile, workspace}`, `hosts [HostInfo]` (pc first, see Hosts), `profiles [{id, host, label}]`, `workspaces [{id, type}]`, `panes [Pane]`, `layout`, `windowsPty` (`{backend: "conpty", buildNumber}` on a Windows hub, else `null`), `transport` (`"loopback"` or `"tailscale"`), `tunnel` (Tunnel, or `null` when `mac.tunnel` is off), `target`, `targets`, `status`, `scopeLib` (`"cyber-base"` or `"built-in"`), `signals [SignalEntry]` (most severe first), `signalLib` (`"cyber-base"` or `"built-in"`), `options` (Options), `bindings` (Bindings), `commands [string]` (command names and aliases, for `Tab` completion), `buffers [BufferInfo]` (paste buffers, newest first), `popup` (Popup or `null`), `pipes [PipeInfo]` (piped panes), `alerts [Alert]` (flagged windows) |
| `snapshot` | `pane`, `cols`, `rows`, `data` - the pane's screen plus up to 5,000 lines of scrollback, serialized by the hub's headless xterm.js. Sent for every pane right after `hello` and when a lagging client catches up; output frames for that pane that arrived meanwhile follow it in order |
| `clients` | `n` (attached clients) |
| `panes` | `panes [Pane]` |
| `spawned` | `pane Pane` |
| `pane` | `pane Pane` - broadcast on every change (state, title, size, pid, exit) |
| `clear-history` | `pane` (id) - stage 14: `clear-history` dropped that pane's scrollback on the hub; the page drops its copy the same way (the visible screen stays). Exactly `t` and `pane`; sent in order with the pane's output frames (after the pane's snapshot when one is on its way) |
| `closed` | `pane` (id) - followed by a `layout` without that pane |
| `layout` | `layout` - the shared layout after any change |
| `tunnel` | `tunnel Tunnel` - broadcast when the reverse tunnel changes state |
| `target` | `target Target | null`, `targets [{name, hasScope, hasRules}]` - broadcast when the active target changes |
| `status` | `status Status` - broadcast when a probe result changes |
| `scope-result` | `target`, `host`, `ok`, `via` (when ok) or `why` |
| `burp` | `entries [FeedEntry]`, `dropped {outOfScope, static, duplicate}` or `null`, `down` (bool) - broadcast when new in-scope requests appear |
| `burp-action` | `action` (`repeater` / `evidence`), `ok`, `file?` (evidence), `error?` |
| `bola` | `ok`, `result {target, url, method, verdict, severity, reasons, statuses, scopeVia}` or `error` - never any header or token |
| `signals` | `entries [SignalEntry]` - a broadcast batch of new hits (about every 250 ms at most); or `reset: true`, `entries` (the whole board), `lib` - after a target change or `signals-clear` |
| `captured` | `ok`, `pane`, `file` (relative: `targets/<t>/findings/evidence/pane-<time>-<id>.txt` or `run/snapshots/...`) or `error` |
| `shortlist` | `target`, `ok`, `at` (ISO time) and `changed`, `items`, `bytes` when ok, or `error` and `missing` (no file on the Mac) |
| `gitstatus` | `workspace`, `ok`, and `repo: false` (not a repository), or `repo: true`, `branch`, `files [{file, x, y, from?}]` (repo-relative names, two status letters), `truncated`; or `error`. Never a folder path |
| `gitdiff` | `workspace`, `ok`, `file`, `diff` (masked text, at most 256 kB), `truncated`, `note?` (secret file, untracked, binary); or `error` |
| `workspaces` | `workspaces [{id, type, runtime?}]` - broadcast after an add or remove; never a folder |
| `wsresult` | `action` (`add` / `remove`), `ok`, `name` or `error` |
| `sent` | `pane`, `ok`, `chars`, `execute`, `host`; or `warn: "secret"` (a remote target, nothing written yet) with `host`, `label` (stage 12: the aimed pane's host label, e.g. `"VPS"`) and `remote [{pane, label}]` (stage 12: every remote pane the secret would reach, with its host label); or `error`. Never echoes the text. A reply to `buffer-paste` adds `buffer` (the buffer's name), also with `warn`. When the pane is in a synchronized window and the send reaches more than one pane: `synced` (panes reached; on success, panes that took it) and, with `warn`, `mac [paneId]` (the stage 11 name, kept for older pages: the pane ids of `remote`, whatever their host; see Synchronized panes) |
| `buffers` | `buffers [BufferInfo]` - broadcast after any buffer change (set, delete, eviction) |
| `buffer-saved` | `req`, `ok`, `name`, `size` (bytes); or `error` (empty, too big). Never the text |
| `cmd-result` | `req`, `ok`, `output` (text, may be several lines) or `error` - redacted, at most 512 kB; `action?`, `mode?` (see choose-tree below); stage 13: `duration?` (display-panes, milliseconds) and `matches [FindMatch]?` (find-window); nothing else |
| `preview` | `req`, `pane`, `ok`, `cols`, `rows`, `text` (masked screen text, at most 8 kB); or `error` (`no such pane`), with `limited: true` when the request came too fast |
| `options` | `options` (Options), `bindings` (Bindings) - broadcast after `set-option`, `bind-key`, `unbind-key` or `qmux.conf` |
| `popup` | `popup` (Popup or `null`) - stage 11, broadcast when a popup opens (`display-popup`) and when it closes (see Popups) |
| `pipes` | `pipes [PipeInfo]` - stage 11, broadcast when a `pipe-pane` pipe starts or stops (see pipe-pane) |
| `alerts` | `alerts [Alert]` - stage 11, broadcast when the set of flagged windows changes (see Window alerts) |
| `error` | `message` |
| `pong` | `id` |

`gitstatus`, `gitdiff`, `workspaces`, `wsresult`, `sent`, `cmd-result`, `options`, `preview`,
`buffers` and `buffer-saved` pass the leak interlock like the stage 6-8 messages; `gitdiff`,
`cmd-result` and `preview` text must be fully masked and every `file` relative. A `BufferInfo`
(in `buffers` and `hello.buffers`) may hold only `name`, `size`, `lines` and `preview`, its preview
must be fully masked and its name a plain buffer name; `buffer-saved` may hold only `req`, `ok`,
`name`, `size` and `error`; a `buffer` name in `sent` must be a plain buffer name, its `host` a host
id, its `label` a host label, `mac` a list of pane ids and `remote` a list of `{ pane, label }` with
exactly those two keys (no host target, port or other detail). `popup` (and
`hello.popup`) passes the interlock too: `null` or a Popup with exactly `pane`, `w`, `h` (whole numbers
20-95) and `closeOnExit` (bool), and a `popup` message holds nothing else. `pipes` (and
`hello.pipes`) holds PipeInfo entries `{ pane, name }` only: a pane id and a bare `*.log` file name
(`[A-Za-z0-9_.-]`, no `..`, nothing `redact.js` would mask), never a folder and never piped text.
`alerts` (and `hello.alerts`) holds Alert entries `{ window, activity, silence }` only: a window id
and two booleans. A `cmd-result` (stage 13) holds only `t`, `req`, `ok`, `output`, `error`, `action`,
`mode`, `matches` and `duration`; `action` / `mode` are short lowercase words, `duration` whole
milliseconds, and each `matches` entry exactly `{ window, index, pane, kind, text }` with `kind` one
of `name`, `title`, `content` and a masked `text` of at most 400 characters (see find-window). A `pipes` / `alerts` message holds nothing but its list. A top-level `hosts` field
(`hello.hosts`, or any later message) holds HostInfo entries only (see Hosts).
Stage 14.2: `pane`, `spawned`, `panes` (and `hello.panes`) pass the interlock too: every Pane passes
the forbidden-key walk, `customTitle` (when there) is `true` or `false`, and `title` is a string of at
most 400 characters that `redact.js` leaves alone. `clear-history` holds exactly `t` and `pane` (a pane
id), nothing else.

**Output** is a binary frame: `0x01` | pane id (u32, big endian) | raw terminal bytes.
All clients receive the output of all panes. A client that falls more than 8 MiB behind stops
receiving output; once its socket drains below 1 MiB it gets fresh snapshots instead of the backlog.

**Terminal queries** (cursor position, device attributes, mode and colour queries) are answered by the
hub's headless terminal only. Browser terminals swallow them, so a process gets one answer however
many clients are attached.

## Pane

```
{ id, host: "pc" | "mac" | <any hosts[] id>, workspace, workspaceType: "general" | "bugbounty",
  profile, title, state: "running" | "idle" | "needs_input" | "reconnecting" | "exited",
  cols, rows, pid, exitCode, reconnects?, session?, popup?, customTitle? }
```

`popup: true` (stage 11) marks the pane of a `display-popup`; the field is left out otherwise.
`customTitle: true` (stage 14) marks a title pinned with `select-pane -T`; the field is left out
otherwise. Every title (the profile's label, OSC 0 / 2, `select-pane -T`) has its control characters
removed and is masked by `redact.js` on the hub before any client sees it.

State rules: output within the last 2 s -> `running`; silence -> `idle`; a bell or an OSC 9 / OSC 777
notification -> `needs_input` until the next `input`; process gone -> `exited`. OSC 0 / OSC 2 set `title`
(not while `select-pane -T` pins it; the hub keeps the last one, and `select-pane -T ''` brings it back,
or the profile's label when the shell never set one).
Panes belong to the hub: they keep running when every client disconnects.

Remote panes (`host` is any host but `pc`: `"mac"`, and since stage 12 every `hosts[]` id such as
`"vm"` or `"vps"`) are `ssh -tt` clients. When ssh exits with 255 (link lost) the pane goes to
`reconnecting`: `input` is dropped, `resize` is remembered, and a new ssh starts in the same pane after
1, 2, 4, 8, 15, then 30 s. Output sets it back to `running`. A try that does not stay up for 10 s counts
as failed; after 12 failed tries in a row the pane is `exited`. `reconnects` counts the drops. A pane of
a `persist: "tmux"` profile carries `session`, the tmux session it attaches to on its host:
`"qmux-<id>"` on the mac host (unchanged), `"qmux-<host id>-<id>"` on any other (`"qmux-vps-4"`);
`kill` and `close` end that session, a hub shutdown does not. A `spawn` for a profile whose host is not
defined answers `error` (`profile x: host "y" is not defined ...`); a config with such a profile does
not start at all. Setup: [MAC.md](MAC.md).

## Hosts (stage 12)

```
HostInfo = { id, label, color, kind: "local" | "remote" }
```

`hello.hosts` lists every host the hub knows: first `{ id: "pc", label: "PC", color: "blue", kind:
"local" }` (the built-in ConPTY host), then each remote host of `config.hosts[]` / the legacy
`config.mac` block (README, Hosts), e.g. `{ id: "mac", label: "MAC", color: "violet", kind: "remote" }`.
`id` is `[a-z][a-z0-9-]{0,15}` (the value a profile's `host` and a Pane's `host` use), `label` is the
badge text `[A-Z0-9-]{1,8}`, `color` is a name from the fixed palette `amber`, `teal`, `blue`,
`violet`, `rose`, `emerald` (the browser maps it to a fixed class `c-<colour>`, never to a style
value; an unknown colour or host id gets the grey `c-unknown`). The browser takes every host badge,
label and the top bar's remote links from this list (`hostCatalog` in `public/ui.js`); a hub that
sends no `hosts` is read as `[PC]` + `[MAC]`.

Never sent: a host's ssh `target`, `port`, `identityFile`, `targetsDir`, `tunnel` flag, the legacy
`ssh` program, or any other connection detail. The leak interlock (`src/interlock.js`) checks every
message with a top-level `hosts` field: a non-empty list of objects with exactly the four HostInfo
keys, unique ids, a host id and label of the forms above, a palette colour, `pc` first and only `pc`
with `kind: "local"`. Anything else replaces the message with `{t: "error"}`.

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
{ windows: [Window], current: windowId | null, nextId, lastWindow?: windowId, lastWorkspace?: string }
Window = { id, name, workspace, root: Node, active: paneId, zoom: bool, layout?: string, sync?: true,
           monitorActivity?: true, monitorSilence?: seconds, lastActive?: paneId }
Node   = { pane: id } | { dir: "row" | "col", children: [Node], sizes: [fractions summing to 1] }
```

Focus memory (stage 14): `lastWindow` is the window that was current before the current one
(`last-window`, `Ctrl+B l`, the window target `!`), `lastWorkspace` the workspace that was current
before the last switch to another workspace (`switch-client -l`), and a window's `lastActive` the pane
that was active in it before its active pane (`last-pane`, `Ctrl+B ;`). Every operation in
`public/layout.js` that changes `current` or a window's `active` (select, cycle, split, new window,
zoom, break / join, restore with select) records them, on the hub and in the browser alike; `-d`
(`keepFocus`) keeps them as they were. Each is left out when there is none. The sanitizer keeps them
only when they still point at a window / a workspace that has windows / a pane of that window and are
not the current window / workspace / active pane themselves, so a closed window or pane is forgotten
and a client cannot plant a stale or forged value. `removePane` drops them the same way.
When the current window goes away (`kill-window`, `Ctrl+B &`, or its last pane closes), focus goes
back to `lastWindow` like tmux, if that window is still open; without one it goes to the window that
now has the closed window's index (or the one before it, at the end of the list). Closing a window
that is not current changes neither `current` nor `lastWindow`.
`session-state.json` (save-layout) never stores them.

`sync: true` (stage 11) means the window option `synchronize-panes` is on; the field is left out when
it is off, and the hub's sanitizer keeps it only when it is exactly `true`. It travels with the layout
like every other window field (`hello`, the `layout` broadcast, a client's `layout` proposal), so every
client sees it. A window made by `break-pane` starts without it. `monitorActivity: true` and
`monitorSilence` (a whole number of seconds, 1-86400) are the window options `monitor-activity` and
`monitor-silence` (stage 11); they follow the same rules: left out when off, kept by the sanitizer only
when exactly `true` / a whole number in range, carried with the layout. The alert flags themselves are
never part of the layout (see Window alerts).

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

## Target and Status

```
Target = { name, hasScope, hasRules,
           scope: { hosts, wildcards, outOfScope, pathOnly, ignored },   // counts from scope.txt
           rules: { automatedAllowed, maxRPS, notes } }                  // from rules.md; notes is one line for tooltips
Status = { burp: {port, up}, burpMcp: {port, up}, cyberBase: {port, up},
           localAi: {url, up, api: "ollama" | "openai" | null} | null }   // up is null before the first probe
```

A target is a folder `<targetsDir>/<name>/`; `scope.txt` and `rules.md` are read, nothing else
(`headers.json` and `tokens.json` never leave the PC). Scope rules are cyber-base's `app/lib/scope.js`,
loaded from `cyberBaseDir` (a built-in copy of the same rules when it is missing). Rules follow cyber-base
`interlock.js`: `N requests/sec` in `rules.md` gives `maxRPS = max(1, N - 1)`, no `rules.md` gives 1, and
"automated tooling ... not allowed" or "manual-only" sets `automatedAllowed: false`.

New panes in a `bugbounty` workspace open in the active target: PC panes in `<targetsDir>/<name>`, `[MAC]`
panes in `<macTargetsDir>/<name>` (created, session-less), panes of another remote host with a
`targetsDir` in `<that targetsDir>/<name>` (created; stage 12; without one, in the workspace's folder
for that host), all with `QMUX_TARGET` and `QMUX_MAX_RPS` set.
qmux only shows and passes the limit; cyber-base and the tools enforce it. Pane gets `target`.
The active target is kept in `<run dir>/target.json` and restored when the hub starts. A `target` message
with a name that is not a folder of `<targetsDir>` (or contains `..`, slashes, spaces) gets an `error`.

Leak interlock (`src/interlock.js`): every `hello`, `status`, `target`, `burp`, `bola`, `burp-action`,
`signals`, `captured` and `shortlist` message (and every direct reply) passes
`interlockCheck` before it is sent. No key named `cfg`, `config`, `apiKey`, `env`, `.env`, `token(s)`,
`headers`, `cookie(s)`, `authorization`, `secret(s)`, `password(s)` or `credential(s)` may appear at any
depth; `Target` carries exactly the fields above (no folder paths) and its `rules` only `automatedAllowed`,
`maxRPS`, `notes`. `SignalEntry` objects carry only their own fields (below) and their `line`, `label`
and `pattern` must already be masked; a `file` field anywhere must be a relative name, never a full
local path. A message that fails is replaced by `{t: "error"}` and logged.
Since stage 14 the `layout` broadcast passes the interlock too (`GUARDED` has `layout`): the
forbidden-key walk, a `layout` message carries exactly `t` and `layout`, and in it (and in
`hello.layout`) `lastWindow` must be a window id, every window's `lastActive` a pane id and
`lastWorkspace` a plain workspace name (a string of at most 40 characters that `redact.js` leaves alone).
At the end of stage 14 `GUARDED` (src/interlock.js) holds: `hello`, `status`, `target`, `burp`,
`bola`, `burp-action`, `signals`, `captured`, `shortlist`, `gitstatus`, `gitdiff`, `workspaces`,
`wsresult`, `sent`, `cmd-result`, `options`, `preview`, `buffers`, `buffer-saved`, `popup`, `pipes`,
`alerts`, `layout`, `pane`, `panes`, `spawned` and `clear-history`. A new hub -> client message type
joins this list with its own strict check and a test before it ships.

The target bar is drawn only while the current window belongs to a `bugbounty` workspace; `general`
workspaces get the full height for their panes.

Probes run every 15 s against 127.0.0.1 only: Burp proxy and Burp MCP by TCP connect, the cyber-base
server likewise (it may be offline), and the local AI by `GET /api/tags` (Ollama) then `GET /v1/models`
(OpenAI-compatible: llama.cpp, LM Studio). The local AI URL must be loopback and never a Burp port.

## Quiet Burp feed (stage 7)

```
FeedEntry = { sig, method, host, path, status, length, flags [...],
              reqHeaderLines [string], respHeaderLines [string], bodyPreview }   // all masked / redacted
```

The hub talks to Burp's official MCP server on `http://127.0.0.1:9876/mcp` with Streamable HTTP
JSON-RPC (`initialize`, then `tools/call`: `get_proxy_http_history`, `create_repeater_tab`); a plain
`GET /` is an open SSE stream and would hang, so every call is a POST (same client shape as cyber-base's
`burp_bridge.js`). Polling runs only while a client watches **and** a target is active, so a general
workspace produces no Burp traffic. The quiet filter keeps in-scope requests (cyber-base `scope.js`),
drops static assets, and collapses repeats by `signature` (method + path with ids blanked + status
class), flagging `4xx` / `5xx` and auth. `flags` is a subset of `4xx`, `5xx`, `auth`, `set-cookie`,
`www-auth`, `authz`. Secrets are masked by `redact.js`: `reqHeaderLines` / `respHeaderLines` are strings
(never a `headers` object) and `bodyPreview` is redacted and capped.

Raw history records stay on the hub keyed by `signature`. `burp-repeater` and `burp-evidence` round-trip
only a `sig`, so no request body or header ever leaves on the client's send path. Evidence is written
redacted under `targets/<target>/findings/evidence/`. `burp-bola` runs cyber-base's
`bola_diff.auditEndpoint` with the target's `scope.txt`, `headers.json` and `tokens.json`
(`{ "A", "B" }`); the A/B tokens are read on the hub, used as the `Authorization` header for the live
A/B/unauth requests, and never put in the `bola` reply (only verdict, severity, reasons, status codes
and scope match). It is refused when `rules.md` is manual-only or `tokens.json` is missing.

## Signals, captures and the shortlist hand-off (stage 8)

```
SignalEntry = { n, pattern, label, rank, line, source, pane, host, target, ts }
```

- `n`: entry number, never reused while the hub runs (a `reset` included), so a client counts unread
  entries as those above the highest `n` it has shown.
- `pattern`: cyber-base `SIGNAL_PATTERNS` id (`secret-leak`, `exposure`, `cors-misconfig`,
  `graphql-introspection`, `cloud-bucket`, `open-redirect`, `server-error`, `api-surface`,
  `admin-surface`, `auth-surface`) or `bola`. `rank`: 0 (`secret-leak`) .. 10, with `bola` at 1;
  lists are ordered by `rank`, then newest first.
- `line`: the matching line with ANSI removed, masked (`redact.js`, secret-shaped query parameters,
  every `secret-leak` match, and for a `secret-leak` hit any long opaque token), at most 300 characters.
- `source`: `pane` (then `pane` is its id and `host` its host id: `pc`, `mac`, or since stage 12 any hosts[] id) or `bola` (`pane` and `host` are
  `null`; `line` is `METHOD url -> A <status> / B <status> / unauth <status>`).
- `target`: the active target when the hit was made; `ts`: ISO time.

Only panes of a `bugbounty` workspace feed the board, `[PC]` and every remote host alike; `general` panes never do.
Matching and de-duplication are cyber-base's `app/lib/signalListener.js` (loaded with `createRequire`),
with a built-in copy when cyber-base is missing (`signalLib` says which). A BOLA diff adds an entry only
for `LIKELY_BOLA` and `UNAUTH_ACCESS`. The board keeps 300 entries; when full, the least severe, oldest
entry goes. A target change empties it.

`capture` writes the hub's own plain-text copy of the pane (headless emulator, no colours), always
redacted, to `targets/<t>/findings/evidence/` for a `bugbounty` pane whose target (the pane's own first,
then the active one) exists, and to `<run dir>/snapshots/` otherwise. Files are never overwritten.

`shortlist-sync` runs one read-only ssh command on the Mac (`-n -T`, `BatchMode=yes`,
`StrictHostKeyChecking=yes`, `ClearAllForwardings=yes`) that prints
`<macTargetsDir>/<target>/shortlist.json`. Nothing goes from the PC to the Mac. The bytes must be at
most 2 MB and valid JSON; they are written atomically to `targets/<t>/recon/shortlist.json`, and only
when they changed. `config.shortlist.pollMs` (0 = off, else at least 60000) syncs on a timer while a
target is active and a client is attached.

## Command engine (stage 10)

`Ctrl+B :` (the `cmd` message), the `qmux` CLI (`POST /api/cmd`) and `qmux.conf` all go through
`src/commands.js`. A line is split tmux-style: `'single quotes'` are literal, `"double quotes"` take
`\"` and `\`, a backslash escapes the next character, `#` at the start of a word ends the line.
Flags come before the first plain word (`-hd`, `-t 3`, `-t3`, `--` ends them). Commands never start an
OS program: `run-shell`, `if-shell`, `respawn-*`, `new-session`, `kill-server` and the like are refused,
and new panes start only `config.json` profiles named in the command. `pipe-pane` (stage 11) exists but
only appends to a file, never into a command (see pipe-pane).

```
Options  = { prefix: "C-b", "history-limit": 5000, mouse: "on" | "off", "base-index": 0, "escape-time": 500,
             "display-panes-time": 1000, "font-size": 14,
             theme: "warm-dark" | "slate-dark" | "high-contrast" | "paper-light" }
Bindings = { "<KeyboardEvent.key>": "command line" | null }   // null: an unbound default key
```

Only those eight options exist (`display-panes-time`, 100-10000 ms, since stage 13; `font-size` and
`theme` since stage 14.3). `font-size` (whole number 10-24, default 14) is the pages' default terminal
font size; a page may keep its own size (localStorage `qmux.fontSize`, 10-24, `Ctrl+=` / `Ctrl+-` with
a terminal focused, `Ctrl+0` removes it and goes back to the hub's value) and then sends the new pane
sizes as ordinary `resize` messages. `theme` is one of four preset names, never CSS: the page sets
`<html data-theme="...">` and gives every open xterm (popups too) the preset's palette
(public/ui.js `THEMES`). The interlock refuses an `options` message (or `hello.options`) whose
`font-size` is not a whole number from 10 to 24, whose `theme` is not a preset name, whose values are
not short plain strings or numbers, or that has keys other than `t`, `options` and `bindings`.

Links (stage 14.3, browser only): http(s) URLs in pane text and OSC 8 hyperlinks open only on
`Ctrl+Click` (`Cmd+Click` on macOS), in a new tab with `noopener,noreferrer`; a plain click stays a
terminal click. Every target passes `safeLinkUrl` first: `http:` / `https:` only, at most 2048
characters, trailing punctuation trimmed (a closing bracket stays when the URL opens one), no
credentials, whitespace, control or bidi characters or backslashes, and never a URL with a `t` query
parameter on the hub's origin or port (qmux's own token URL). A URL the terminal wrapped across rows
is read as one link (the scan follows at most 2048 + 64 cells each way; a link cut there is dropped),
so a wrapped token URL is refused as a whole and never linked in pieces. Nothing about links goes over
the wire.

`base-index` changes the window numbers in the status line, the
sidebar, the digit keys and window targets; `mouse off` stops clicks from selecting panes and divider drags from resizing them;
`history-limit` sets the browser scrollback. A binding key is one printable character or `Space`
(stored as `" "`); the browser checks bindings before its own keys, and `Space`, `{`, `}`, `P` and
`r` (stage 13) run `next-layout`, `swap-pane -U`, `swap-pane -D`, `display-popup` and `reload-config`
by default, and (stage 14) `l`, `;`, `!`, `(` and `)` run `last-window`, `last-pane`, `break-pane`,
`switch-client -p` and `switch-client -n`. `,` (rename prompt, then `rename-window -t @id name` as
`argv`) and `&` (y/n, then `kill-window -t @id`) are browser keys that send a `cmd`. Two fixed Ctrl keys after the prefix (stage 13, `CTRL_LINES` in `public/keys.js`, checked
before bindings and plain letters) run `save-layout` (`Ctrl+S`) and `restore-layout` (`Ctrl+R`); see
Session state below.

Every `cmd-result` is redacted (`redact.js` plus a private-key mask). `send-keys` to a remote pane
(any host but `pc`) refuses text `redact.js` would mask unless `--mask` or `--raw` is given; the error
names the host label (`pane 4 is [VPS] and the text holds a secret ...`). `list-panes` and the CLI
`choose-tree` tag each pane with its host label (`[PC]`, `[MAC]`, `[VPS]`, ...). `capture-pane -p` returns
plain text (up to 2,000 lines with `-S -`); without `-p` it saves like `capture`.

### POST /api/cmd

The CLI's endpoint, for this PC only:

- `POST` only (`405` otherwise), `Content-Type: application/json` (`415`), body at most 32 kB (`413`):
  `{ "argv": ["split-window", "-h"] }` or `{ "line": "split-window -h" }`.
- The token must be in the `X-Qmux-Token` header (`401` for a cookie or `?t=` token, so a browser page
  cannot drive it), and the peer must be a loopback address (`403`). `Host` and `Origin` are checked as
  for every request.
- The answer is `200` with the same `cmd-result` object as over the WebSocket, through the same
  interlock.

### qmux.conf

At start the hub runs `run/qmux.conf`, or the file in `QMUX_CONF`, if it exists: a regular file (no
link), at most 64 kB and 1,000 lines. Bad lines are logged as `qmux.conf:<line>: <error>` and the rest
still runs. `source-file` reads the startup file again, or a bare `*.conf` name in the run folder;
nested at most 4 deep. Any other path is refused. `reload-config` (stage 13, `Ctrl+B r`) is
`source-file` for the startup file with a report, see Stage 13 below.

## Popups (stage 11)

`display-popup` / `popup [-E] [-w percent] [-h percent] [-p profile]` (a `cmd` message, the CLI,
`qmux.conf`, or the default key `P`, which runs the line `display-popup`) starts a new pane from a
`config.json` profile (default: the current pane's profile, else `defaultProfile`) in the current
pane's workspace, with `popup: true`, and answers `popup: pane %<id> (<profile>) <w>% x <h>% on <n>
pages; prefix Esc closes it`. It is refused, and nothing starts, when: a positional argument is given
(there is no shell command), the profile is unknown, `-w` / `-h` is not a number (`80` or `80%`; other
values are clamped to 20-95), a popup is already open, or no page is connected.

```
Popup = { pane: id, w: percent, h: percent, closeOnExit: bool }
```

The hub keeps at most one Popup and broadcasts it as `popup` (every page shows it; a page that
connects later gets it in `hello.popup`). The popup pane is an ordinary pane for `input`, `resize`,
`snapshot` and the binary output frames, so its output takes the same path as every pane. It is never
in a window: the hub's layout sanitizer drops it from any `layout` proposal or command, clients never
adopt it (`orphanPanes` skips `popup: true`), `list-panes` / `choose-tree` leave it out, `list-panes -a`
lists it last as `popup: %<id> ... (popup)`, and `split-window`, `select-pane`, `swap-pane`,
`resize-pane`, `break-pane` and `join-pane` refuse it (`pane %<id> is a popup; it is never placed in a
window`). `send-keys`, `paste-buffer`, `send-to-pane` and `buffer-paste` reach it alone, under the
remote secret rule.

The popup closes when its pane is closed (`close`, `kill-pane -t <id>`); with `closeOnExit` (`-E`) the
hub closes the pane as soon as its process exits. Without it an exited popup stays open (the pane is
`exited`) until it is closed. Either way the hub sends `closed` and then `popup` with `popup: null`,
and the pane is gone from the registry; a closed pane sends no further `pane` updates. In the browser
every key goes to the popup while it is open (Esc included); prefix Esc, x or P closes it (a `close`
message), prefix-prefix sends the prefix into it, `?`, `:` and `d` work as usual, and other prefix keys
are held back (`popupCommand` in `public/keys.js`). Focus returns to the window's active pane.

## choose-tree (stage 11)

`Ctrl+B s` and `Ctrl+B w` open the choose-tree overlay in the browser directly (no hub round trip):
every workspace -> window -> pane, built from the shared layout by `public/tree.js`. `s` starts with
the current workspace open and selected, `w` with every workspace and the current window open and the
current window selected. Enter selects the workspace's first window, the window or the pane through
the normal layout path (`layout` message); `x` asks y/n and then sends `close` for the pane, or for
every pane of the window.

The `choose-tree [-s|-w]` command (`-Z` is accepted and ignored) answers a `cmd-result` with
`output` = the whole tree as redacted text (one line per workspace, window and pane, indented) plus
`action: "choose-tree"` and `mode: "s" | "w"`. The browser opens the overlay when a `cmd-result` it
asked for (the `:` prompt or a bound key, e.g. `bind T choose-tree -w`) carries that action, and
ignores the output; the CLI prints the output; `qmux.conf` ignores both.

The preview: while the overlay is open the browser sends `preview` for the selected pane (a window's
active pane; a workspace's current or first window's active pane) shortly after the selection moves
and every 800 ms while it stays, and stops when the overlay closes. The hub reads the pane's screen
rows from its headless terminal plus 100 lines above them (taken at the same moment), masks private
keys in the whole read (an `END ... PRIVATE KEY` marker whose `BEGIN` line is not there masks the key
data above it too), runs `redactText`, keeps only the screen rows and caps the text at 8 kB (the
bottom kept). The reply passes the interlock, which refuses any `preview` text that is not fully
masked.

## Copy mode and paste buffers (stage 11)

Copy mode is the browser's own (`public/copymode.js` moves a copy cursor over the pane's buffer
rows; nothing goes to the hub while you move). `y` / `Enter`, a mouse selection made in copy mode and
`Ctrl+Shift+C` copy to the clipboard and send `buffer-set` with the text.

```
BufferInfo = { name: "buffer3", size: 1234, lines: 12, preview: "first non-blank line, masked, at most 80 characters" }
```

The hub keeps paste buffers in memory only: never written to disk, gone when the hub stops. At most
20; when a 21st arrives the oldest automatic buffer goes (a buffer named with `set-buffer -b` stays
longer). Automatic names are `buffer<N>` from a rising counter, so a name keeps pointing at the same
text; the same text copied twice in a row stays one buffer. A name is 1-32 of `A-Z a-z 0-9 _ . -`
and must not look like a secret. Each buffer holds at most 64 kB of UTF-8 (a longer one is refused,
not cut); control characters other than tab and line breaks are dropped, `\r\n` becomes `\n`.

What a page sees is the `BufferInfo` list only (`hello.buffers`, the `buffers` broadcast): the preview
is the first non-blank line after `redact.js` and the private-key mask ran over the whole text. The
raw text never leaves the hub except into a pane. Commands: `list-buffers`, `show-buffer` (masked by
the command engine like every `cmd-result`), `set-buffer [-a] [-b name] data`, `delete-buffer
[-b name]`, `paste-buffer [-d] [-b name] [--mask|--raw] [-t pane]` and `choose-buffer` (a
`cmd-result` with `action: "choose-buffer"`; the browser opens its list, the CLI prints the output).
`save-buffer` and `load-buffer` are refused.

The remote secret rule (any host but `pc`) applies to every paste: `buffer-paste` answers `sent` with
`warn: "secret"`, `label`, `remote` and `buffer` and writes nothing; the browser shows Send masked / Send as is / Cancel and sends the
same `buffer-paste` again with `mode` and `name` set to that buffer. `paste-buffer` from the prompt,
the CLI or `qmux.conf` fails instead unless `--mask` or `--raw` is given; `--raw` is logged by buffer
name and pane, never with the text.

The browser never keeps a `set-buffer` / `setb` line in the `Ctrl+B :` history (`localStorage`
`qmux.cmdhist`), and drops any such line it finds there.

## Synchronized panes (stage 11)

`set-window-option` / `setw [-u] [-t window] synchronize-panes [on|off]` sets the window's `sync`
flag in the shared layout (no value toggles it, `-u` turns it off) and answers
`synchronize-panes on|off for window <index> (<n> panes)`. `show-window-options` / `showw [-t window]
[option]` prints `synchronize-panes on|off` (and the monitor options, see Window alerts). Any window
option other than `synchronize-panes`, `monitor-activity` and `monitor-silence` is refused.
`list-windows` appends `(synchronized)` to such a window.

Fan-out happens on the hub, so every client agrees:

- `input` for a pane of a synchronized window is written to every pane of that window, each exactly
  once (the aimed pane first, then the window's other panes in layout order). Exited and reconnecting
  panes are skipped (`panes.input` refuses them). Typed input is not scanned for secrets, the same as
  typing into a single pane. A pane in a window without the flag gets its input alone, as before.
- `send-to-pane`, `buffer-paste` and the commands `send-keys` / `paste-buffer` aimed at a pane of a
  synchronized window reach the aimed pane (which must be live) and every other live pane of the
  window. Each pane gets its own bytes: a paste is planned per pane (bracketed paste only where that
  program asked for it).

The remote secret rule covers every pane a send reaches. If any remote pane (any host but `pc`) among
them would get text `redact.js` masks, nothing is written to any pane: `send-to-pane` / `buffer-paste`
answer `sent` with `warn: "secret"` plus `remote` (`[{pane, label}]` of those panes), `mac` (the same
pane ids, the stage 11 field) and `synced` (how many panes the send reaches), and the browser shows
the same Send masked / Send as is / Cancel sheet, naming those panes with their labels;
`send-keys` / `paste-buffer` fail with `pane <id> is in a synchronized window with [VPS] pane <ids>
...` (one group per label, e.g. `[MAC] pane 3, [VPS] pane 4`) unless `--mask` or `--raw` is given.
With `mode: "masked"` / `--mask` the remote panes get the masked text and the `[PC]` panes the text as
is (the single-pane rule: a `[PC]` pane is never asked). With `mode: "raw"` / `--raw` the hub logs
every remote pane that got the unmasked text by label (`[VPS] pane 4`), never the text. A successful `sent` for a send that reached more than one pane adds `synced` (how many panes took
it); a `cmd-result` says `sent to <n> synchronized panes` / `pasted into <n> synchronized panes`.

The browser shows a `SYNC` chip in the status line for the current window and an `S` next to the
window in the sidebar; a window whose panes run on two hosts shows `SYNC [PC+VPS]` / `SYNC [MAC+VPS]`
(labels from `hello.hosts`), on more than two `SYNC [MIXED]`, both with `S!` in the warning colour
(`syncBadge` in `public/ui.js`). There is no default key; `bind S setw
synchronize-panes` makes one.

## pipe-pane (stage 11)

`pipe-pane` / `pipep [-o] [-t pane] [name]` (a `cmd` message, the CLI, `qmux.conf` or a bound key)
appends the pane's output from now on to `<run dir>/pipes/<name>` (`src/pipes.js`). Without a name the
file is `pane-<id>-<ISO time with - for : and .>.log`.

- **Name rule** (`pipeName`): a bare file name of `A-Z a-z 0-9 _ . -`, 1-100 characters, not starting
  with `.` or `-`, no `..`, no `/` or `\`, no drive (`C:`) or `~`, not a Windows device name (`con`,
  `prn`, `aux`, `nul`, `com0-9`, `lpt0-9`), nothing `redact.js` would mask; `.log` is appended unless the
  name ends in `.log`. Anything else fails with `pipe-pane: refused: ...` (`... is empty`, `... is a
  path`, `... holds ..`, `... has characters other than ...`). The resolved file must sit directly in the
  `pipes` folder and, if it exists, be a plain file (no folder or link); it is opened for appending. The
  name is checked before anything else, so a bad name is refused whatever the pane's state.
- **No command:** more than one positional argument fails with `pipe-pane: no shell command: qmux never
  pipes into a program ...`; tmux's `-I` / `-O` are unknown flags. Nothing but that one file is ever
  written.
- **Toggle:** on a piped pane, `pipe-pane` (without `-o`) stops the pipe and answers `pane %<id>: pipe to
  pipes/<name> stopped (<bytes> bytes in the file)`; `-o` answers `pane %<id> is already piped to
  pipes/<name>` and changes nothing. On a pane without a pipe it starts one and answers `piping pane
  %<id> to pipes/<name> in the run folder (ANSI-stripped, masked, at most 50 MB); ...`. A pane that has
  exited cannot be piped; a name in use by another pane's pipe is refused.
- **Masking:** raw output is decoded (UTF-8, split characters kept), cursor-row moves become line
  breaks, then ANSI sequences (CSI, OSC, other ESC sequences, control characters) are stripped and the
  text is cut into lines. Each line is masked before it is written: a private key block from its
  `BEGIN ... PRIVATE KEY` line to its `END` line becomes `**** (private key)` / `****` (the state carries
  across chunks), every other line goes through `redactText`. A line without its line break yet waits
  (a line over 64 kB is written up to its last blank, so a token is not cut); the rest is written when
  the pipe stops. Trailing blanks are trimmed and runs of blank lines become one.
- **Cap:** 50 MB per file. A write that would pass the cap writes the whole lines that fit, then
  `[qmux] pipe-pane stopped: pipes/<name> reached the 50 MB cap`, closes the file, stops the pipe and
  logs `pipe-pane: pane <id> stopped at the 50 MB cap (pipes/<name>)` on the hub. A file already at the
  cap is not reopened. A write error also stops the pipe (logged).
- **End:** the pipe stops (partial line written) when the pane exits, when it is closed, and when the
  hub shuts down.
- **Status:** `list-panes` adds `(piped)`. The hub broadcasts `pipes` (PipeInfo `{ pane, name }`, ordered
  by pane) whenever a pipe starts or stops, and sends it in `hello.pipes`. The browser shows a `PIPE` tag
  in the pane's title bar (its tooltip names `pipes/<name>`). The run folder's path is never sent to a
  client; command replies name `pipes/<name>` only.

## Window alerts: monitor-activity / monitor-silence (stage 11)

`setw [-u] [-t window] monitor-activity [on|off]` (no value toggles) and `setw [-u] [-t window]
monitor-silence <seconds>` (a whole number 0-86400; `0` or `-u` turns it off; a value is required) set
`monitorActivity` / `monitorSilence` on the window (see Layout). `showw [-t window] [option]` prints
`synchronize-panes`, `monitor-activity` and `monitor-silence` (`0` when off).

The hub decides the flags (`stepMonitor` in `src/monitor.js`, pure, over times): it keeps the time of
each pane's last output and evaluates every second, 100 ms after output, and after every layout change
(`cmd` commands, a client's `layout`, a closed pane). The current window is the shared layout's
`current`, the same for every client.

- **activity** (`#`): `monitorActivity` is on, the window is not current, and a pane of it wrote output
  later than both the moment the window was last current (or first seen) and the moment the option was
  turned on.
- **silence** (`~`): `monitorSilence` is N, the window is not current, and N seconds passed since the
  latest of: a pane of it wrote output, the window was last current (or first seen), the option was
  set to its current value.
- A flag stays until the window becomes current (or the option is turned off); the current window is
  never flagged. A window that disappears takes its flags along.

The hub broadcasts `alerts` (Alert `{ window, activity, silence }`, flagged windows only, by window id)
whenever the set changes, and sends it in `hello.alerts`. `list-windows` appends `#` / `~` after the
window's flags. The browser shows the marks after the window name in the status line (`1:build#`) and
next to the window in the sidebar (`alertMarks` / `statusWindows` in `public/ui.js`), never on the
current window, so a select clears them at once on the selecting page.

## Stage 13: tmux core commands and fixes

### -d keeps the focus

`split-window -d`, `new-window -d`, `break-pane -d` and `join-pane -d` never change the shared
layout's `current` window (unless that window is gone, e.g. `join-pane -d` took its last pane), and
`split-window -d` / `join-pane -d` leave the active pane of the window they changed as it was
(`keepFocus` in `public/layout.js`). So `split-window -d -t <pane in another window>` adds the pane
there and every page stays where it was. Without `-d`, as in tmux, the new pane becomes active and its
window current.

### Zoom: Ctrl+B z and resize-pane -Z

Both run `zoomPane(layout, pane)` (`public/layout.js`): zooming in zooms that pane (it becomes its
window's `active`), zooming out keeps `active`, `current` never changes, and a window with one pane is
left alone with the answer / flash `zoom needs two panes in the window`. `Ctrl+B z` zooms the active
pane; a pane's zoom button zooms its own pane; `resize-pane -Z [-t pane]` the target (default: the
current pane).

### display-panes (Ctrl+B q)

`Ctrl+B q` is handled in the browser (no hub round trip): a large number, the pane's index in the
current window from 0, over every shown pane (one when zoomed), the active one highlighted. A digit
selects that pane (a `layout` message, like a click); any other key closes the numbers, and so does
the option `display-panes-time` (milliseconds, 100-10000, default 1000). The command
`display-panes` / `displayp [-d milliseconds]` (prompt, bound key, CLI) answers a `cmd-result` with
`action: "display-panes"`, `duration` (from `-d` or the option) and `output` = one line per pane
(`0: %3 [PC] title (active)`); the page shows the numbers for `duration`, the CLI prints the text.

### find-window (Ctrl+B f)

`Ctrl+B f` opens the bottom prompt (`find`); `Enter` sends `cmd` with `argv: ["find-window", "--",
pattern]` (so the pattern needs no quoting and never enters the `:` history). The command,
`find-window` / `findw [-C] [-N] [-T] [-i] [-Z] match`:

- searches window names (`-N`), pane titles (`-T`) and pane screen text (`-C`); none of the three
  means all. Only panes in windows (a popup pane never is one). `-Z` is accepted and ignored; `-r`
  (regular expressions) is refused.
- matches a plain substring, or a glob where `*` is any run and `?` one character (unanchored, like
  tmux's `*match*`), case-insensitive unless the pattern holds a capital letter (`-i`: always). At
  most 200 characters.
- reads each pane's screen as the choose-tree preview does (screen rows plus 100 lines of context,
  private keys and `redact.js` masked, `previewText` in `src/capture.js`), and masks window names and
  titles as well, **before** matching: a pattern can never find, show or confirm an unmasked secret.
- answers `cmd-result` with `action: "find-window"`, `output` (one line per match, `index: %pane
  [HOST] kind: snippet`, for the CLI) and `matches`:

```
FindMatch = { window: windowId, index: window index as shown (base-index), pane: paneId,
              kind: "name" | "title" | "content", text: masked snippet, at most 160 characters }
```

  in layout order: per window its name, then per pane its title and up to 5 matching screen lines;
  at most 200 matches. Each `text` goes through `clean()` again, and the interlock refuses any
  FindMatch with another key, a bad id, an unknown kind, more than 400 characters or text
  `redact.js` would still mask. No match is an error (`find-window: nothing matches "x" in ...`).

The page opens a sheet of the matches (`j` / `k` / arrows move, `g` / `G` ends, `Enter` or a double
click selects the pane - its window becomes current - or the window when the pane has gone, `q` /
`Esc` leave).

### reload-config (Ctrl+B r)

`reload-config` (default key `r`, a `DEFAULT_LINES` entry, so `bind` / `unbind` can change it) reads
the hub's startup conf (`run/qmux.conf` or `QMUX_CONF`) with the same rules as at start (a regular
file, at most 64 kB and 1,000 lines) and runs every line through the command engine. The answer is
`ok` with `qmux.conf reloaded: <n> commands`, or `ok: false` with an `error` whose first line is
`qmux.conf reloaded: <n> commands, <m> bad lines` followed by one `qmux.conf:<line>: <error>` per bad
line; the same lines go to the hub's log. A missing file, a folder or a file over 64 kB answers
`reload-config: qmux.conf not loaded: <why>` (never a folder path). Every line runs through
`execute()`, which never throws, so no conf content can stop the hub; a conf that runs
`reload-config` itself stops at 4 levels. Like tmux's `source-file` it adds to the current options
and bindings and resets nothing.

### Clipboard paste (Ctrl+Shift+V)

The browser reads the clipboard (a refusal shows `paste blocked by the browser`). When the paste
reaches only `[PC]` panes (the active pane, or every pane of its synchronized window) the terminal
pastes it as typed input (`input`), as before. When it reaches any remote pane - the pane's host is
not `pc` (an unknown host counts as remote), or it sits in a synchronized window with one
(`clipboardRoute` in `public/ui.js`) - the page sends `send-to-pane` with `text`, no `execute` and a
`req`, and nothing else: the hub's own check decides. A secret for any remote pane reached answers
`sent` with `warn: "secret"` and writes nothing; the page shows Send masked / Send as is / Cancel
and repeats the message with `mode`. So a clipboard paste into a remote pane follows the send-to-pane
rules: control characters dropped, no Enter, bracketed paste when the program asked for it (else
line breaks become spaces), at most 16 kB (a longer clipboard is refused in the page). With a popup
open the paste goes to the popup pane.

## Session state: save-layout / restore-layout (stage 13)

Two commands (no new message type: the page sends `cmd`, the CLI `POST /api/cmd`, the answer is a
plain `cmd-result` with `output` / `error` text, through the interlock like every reply). Keys:
`Ctrl+B Ctrl+S` and `Ctrl+B Ctrl+R` (see Command engine). Neither takes a file argument: the file is
always `<run dir>/session-state.json`, and answers name it `run/session-state.json`, never a folder.

- `save-layout`: writes the file atomically (an exclusive temp file `.session-state.json.<pid>.<random>.tmp`
  in the run folder, owner-only mode, then a rename; on any error the temp file is removed and the
  old file stays). Answer: `saved <n> windows, <m> panes to run/session-state.json (layout and profile
  names only, no pane text)`, plus one line per thing left out (a pane whose profile name is not a
  plain name, a window name that looks like a path). No window: `ok: false`, nothing written.
- `restore-layout [-a]`: reads the file (a regular file, at most 256 kB), checks the schema below and
  opens new panes from `config.json` profiles by name. Answer: `restored <n> windows, <m> panes from
  run/session-state.json (saved <time>)`, then `options: base-index <n>, mouse <on|off>` (empty hub
  only) and one `skipped: ...` line per pane or window left out.

The restore rule: with **no windows** open, the saved windows, the current window, `base-index` and
`mouse` come back. With windows open, `restore-layout` answers `ok: false` (`<n> windows open; nothing
restored. restore-layout -a adds the saved windows after them (nothing open is closed)`) and opens
nothing. `restore-layout -a` appends the saved windows after the open ones (new window ids) and changes
nothing open: no pane closes, the current window and every active pane stay, and the saved options are
not applied. Open plus saved windows above 64 is refused.

Skipped (and listed), never an error for the rest: a pane whose profile is not in `config.json`, a pane
whose profile now runs on another host than the saved host id, a window whose workspace is not defined,
a pane whose spawn fails. Splits that lose a pane collapse; a window that loses its active pane makes
its first pane active.

```
SessionState = { qmux: "qmux-session-state", version: 1, savedAt: "<ISO time, Z>",
                 options: { "base-index"?: 0-9, mouse?: "on" | "off" },
                 workspaces: [Name],                  // at most 128
                 current: <window index> | null,
                 windows: [Window] }                   // at most 64
Window       = { name: WindowName | "", workspace: Name, active: <leaf index>, zoom?: bool,
                 layout?: <preset layout>, sync?: bool, monitorActivity?: bool, monitorSilence?: 0-86400,
                 root: Node }
Node         = { profile: Name, host: <host id> }
             | { dir: "row" | "col", sizes: [fraction > 0, <= 1], children: [Node] }   // 2-32 children, depth <= 16
Name         = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,39}$/ without ".."
WindowName   = at most 60 characters; no control, zero-width or bidi characters; no / or \, no "..",
               no "C:" or "~" at the start; nothing redact.js would mask
```

The schema is strict: an unknown key at any level (`__proto__` included), a missing or mistyped
field, a bad name, more than 128 panes in all, or a file over 256 kB refuses the whole file
(`restore-layout: run/session-state.json refused (<why>); nothing restored`). The file never holds
pane output, scrollback, titles, command history, buffer contents, pipe files, tokens, folders, ssh
targets, ports, identity files or other connection details; window names are masked before they are
saved.
