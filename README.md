# qmux

A tmux-style shared terminal for a Windows PC and a Mac: a general-purpose multiplexer with a
first-class bug bounty layer (target and scope bar, quiet Burp feed, signals, evidence snapshots).
See [docs/DESIGN.md](docs/DESIGN.md).

The hub runs on the PC. Both machines attach to the same live session from a browser:
the PC locally, the Mac through an SSH reverse tunnel or Tailscale. Shells, Burp output and recon
output sit side by side in panes, and either machine can type into them.

> Status: **v1.0.0** (stages 1-14 done) - real shells in the browser through xterm.js, panes that outlive the browser,
> windows and splits shared by every client, tmux keys (`Ctrl+B`), search, copy mode and detach
> ([docs/PROTOCOL.md](docs/PROTOCOL.md)). `[MAC]` panes over ssh that reconnect in place, optional tmux
> persistence, reverse tunnel or Tailscale for the Mac's browser ([docs/MAC.md](docs/MAC.md)).
> Target and scope bar, a quiet Burp feed (Repeater, evidence, BOLA diff), a Signals tab,
> `Ctrl+Shift+S` pane captures and a Mac -> PC shortlist hand-off for bugbounty workspaces.
> For every workspace: a Preview tab for local dev servers, a read-only Git Diff tab, `+ Workspace`
> from the sidebar and send-to-pane between `[PC]` and `[MAC]` panes.
> One tmux command engine behind the `Ctrl+B :` prompt, the `qmux` CLI and `run/qmux.conf`.
> tmux power features: `choose-tree` with a masked preview, vi copy mode, paste buffers,
> `synchronize-panes`, `display-popup`, masked `pipe-pane` logs and `monitor-activity` / `monitor-silence`.
> More hosts: `hosts[]` adds `[VM]`, `[VPS]` and other ssh hosts next to `[PC]` and `[MAC]`, each
> with its own badge colour, tmux persistence, in-place reconnect and the same secret check.
> Daily-use tmux core: `display-panes`, masked `find-window`, live `reload-config`, tmux-like `-d`
> focus, and `save-layout` / `restore-layout` that keep structure only (no pane text).
> tmux parity: `last-window` / `last-pane`, `swap-window`, `move-window`, `switch-client`, pinned pane
> titles (`select-pane -T`) and `clear-history`; four theme presets, a per-browser font size and
> safe `Ctrl+Click` links.
> See [docs/ROADMAP.md](docs/ROADMAP.md).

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

## Hosts

`[PC]` is always the built-in local host (ConPTY on the PC). Remote ssh hosts go in `config.json` as
`hosts`, a list (at most 16) of:

```json
"hosts": [
  { "id": "mac", "label": "MAC", "color": "violet", "target": "mac", "tunnel": false },
  { "id": "vm",  "label": "VM",  "color": "teal",   "target": "vm-box" },
  { "id": "vps", "label": "VPS", "color": "rose",   "target": "user@vps.example", "port": 2222,
    "identityFile": "~/.ssh/qmux_vps", "targetsDir": "~/bugbounty-recon" }
]
```

| Field | Rule |
| --- | --- |
| `id` | required; `[a-z][a-z0-9-]{0,15}`, unique; never `pc`. Profiles name it in `host` |
| `label` | badge text, `[A-Z0-9-]{1,8}`, unique, never `PC`; default: the id in upper case |
| `color` | one of `amber`, `teal`, `blue`, `violet`, `rose`, `emerald` (never a CSS value); default: the first one nobody uses yet (`[PC]` has `blue`, a `mac` host prefers `violet`) |
| `target` | required; an ssh alias from `~/.ssh/config` or `user@host` (letters, digits, `. _ -`) |
| `port` | optional, whole number 1..65535, passed as `-p <port>` |
| `identityFile` | optional plain path (no quotes, shell characters or leading `-`), passed as `-i <path> -o IdentitiesOnly=yes` |
| `tunnel` | optional `true` / `false`; only the `mac` host may have it (the reverse tunnel for the Mac's browser, [docs/MAC.md](docs/MAC.md)) |
| `targetsDir` | optional remote folder (`~`, `~/...` or `/...`, no `..`) for bugbounty target folders on that host |

Any other key in an entry is refused, and a bad entry stops the hub at start with a message naming
the entry. Every ssh keeps the fixed options (`BatchMode=yes`, `StrictHostKeyChecking=yes`, nothing
forwarded); `port` and `identityFile` are separate argv elements, never a shell string. The browser
only ever learns `{ id, label, color, kind }` per host (`hello.hosts`, [docs/PROTOCOL.md](docs/PROTOCOL.md#hosts-stage-12)).

Compatibility with the `mac` block (still the shipped default):

- no `hosts`: `config.mac` becomes the host `{ id: "mac", label: "MAC", color: "violet" }` with its
  `target`, `tunnel`, `port`, `identityFile` and `macTargetsDir` - nothing changes for a mac-only config;
- `hosts` without a `mac` entry: `config.mac` is still added as that `mac` host (listed right after `[PC]`);
- `hosts` with a `mac` entry: that entry wins and `config.mac` is ignored as a whole (the hub logs
  `config.mac is ignored`); its `targetsDir` falls back to `macTargetsDir`.

The `mac` block itself is carried over as it is and checked where it is used, as before.

### Remote hosts at run time (stage 12)

- **Every remote host runs panes.** A profile's `host` names `pc` or any host id (`"host": "vps"`);
  its pane is an ssh terminal on that host, built from the same fixed options plus that host's
  `-p` / `-i`. A profile whose `host` is not defined stops the hub at start (`config: profile "x":
  host "y" is not defined`) and is refused at pane start too: it never falls back to the PC.
- **Reconnect** works for every remote host exactly as for `[MAC]`: ssh exit 255 keeps the pane, its
  id and scrollback, shows `[qmux] link to [VPS] lost ... reconnecting` (`the Mac` for the mac
  host) and tries again with a growing pause; it gives up after 12 failed tries.
- **`persist: "tmux"`** works on every remote host. The session is `qmux-<pane id>` on the mac host
  (unchanged) and `qmux-<host id>-<pane id>` elsewhere (`qmux-vps-4`); kill and close end it, a hub
  shutdown leaves it running. Without tmux on the host the plain program runs.
- **Workspace folders per host:** a workspace may carry `hostCwds`, `{ "<host id>": "<folder>" }`
  (`~`, `~/...` or `/...`, letters, digits, space `. _ - /`, no `..`), checked at start (a bad one
  stops the hub) and in `run/workspaces.json`. The mac host falls back to `macCwd`; a host without
  an entry starts in the login folder.

```json
"workspaces": {
  "home": { "type": "general", "cwd": "~", "macCwd": "~", "hostCwds": { "vps": "~/work", "vm": "/srv/lab" } }
}
```

- **Bugbounty target folders:** the mac host keeps `macTargetsDir/<target>` (or its `targetsDir`);
  another host with a `targetsDir` gets `<targetsDir>/<target>` (created first), a host without one
  opens its pane in the workspace folder. `QMUX_TARGET` / `QMUX_MAX_RPS` are set on every host. The
  shortlist hand-off and the reverse tunnel stay with the mac host.
- **The remote secret rule covers every remote host** (below): send-to-pane, `send-keys`,
  `paste-buffer`, `Ctrl+B ]` / `Ctrl+B #` pastes and synchronized windows, with the real label in
  every message (`pane 4 is [VPS] and the text holds a secret ...`).

### Host badges in the browser (stage 12)

Every host badge (`[PC]`, `[MAC]`, `[VM]`, `[VPS]`, ...) takes its label and colour from
`hello.hosts`: pane title bars, the sidebar's pane rows, choose-tree (`Ctrl+B s` / `w`) rows and its
preview head, the send-to-pane list, choose-buffer, the Signals board and the secret question. Each
palette colour is one fixed CSS class (`c-amber`, `c-teal`, `c-blue`, `c-violet`, `c-rose`,
`c-emerald` in `public/theme.css`); the page never uses a value from the hub as CSS. `[PC]` stays
blue and `[MAC]` violet, so a mac-only config looks as before. A host id the page does not know
shows as its id in upper case in grey; a host it cannot read shows as `[REMOTE]`, never `[PC]`. A
reconnecting pane's ring blinks in its host's colour.

The new-window profile picker tags every profile with its host (`[VPS] vps tmux`); when the profiles
span more than two hosts they are grouped by host as well. The hub's profile lists (`display-popup`
refusal, an unknown profile name) name the host of each profile too: `-p pwsh [PC] | vps-tmux [VPS]`.

## Using it

The page has three columns: workspaces, windows and panes on the left; the panes of the current window
as cards in the middle; a drawer on the right whose tabs follow the workspace type (`general`: Preview,
Git Diff; `bugbounty`: Burp, Signals, Scope). Drag the line between two cards to resize them.
Windows and splits are shared: a split made on the PC shows up on the Mac.

### General workspaces: Preview, Git Diff, + Workspace, send-to-pane

- **Preview** frames a local dev server: pick `127.0.0.1` or `localhost`, a port (1024-65535; qmux's
  own port and Burp's 8080 / 9876 are refused) and a path, then Reload; Open shows it in a new tab.
  The default host is the loopback name qmux is not served on, so qmux's cookie never reaches the dev
  server. Seen from the Mac, `127.0.0.1` is the Mac's own loopback.
- **Git Diff** lists the changes of the workspace's PC folder (`git status`, read only) and shows the
  coloured diff of the file you click. Diff text is masked by `redact.js`; secret files (`.env`,
  `tokens.json`, `headers.json`, keys) never show their diff. A folder that is not a repository says so.
- **+ Workspace** (under the workspace list) adds a `general` or `bugbounty` workspace with a PC
  folder that must exist and an optional Mac folder. It is saved in `run/workspaces.json`, never in
  `config.json`; `x` next to it removes it once its panes are closed. (The `workspace-add` message
  also takes `hostCwds` for defined remote hosts, checked like config.json's.)
- **Send to pane** (arrow button in a pane head) sends the selection or typed text to another pane.
  `Execute` is off by default: the text waits at the prompt and no line runs. Text for a pane on any
  remote host (`[MAC]`, `[VM]`, `[VPS]`, ...; every host but `[PC]`) that holds a token or secret
  header asks first: Send masked, Send as is, or Cancel. The question names the real host label.

### Bugbounty workspaces: target and scope bar

qmux is a general terminal first. The top bar appears only while the current window belongs to a
`bugbounty` workspace; in `home` and every `general` workspace it is gone and the panes take the full
height. It shows, left to right:

`TARGET` (picker) | `SCOPE` (LOCKED / NONE) | `RPS` | `AUTO` (OK / MANUAL ONLY) | `MAC` | `BURP 8080` | `MCP 9876` | `CB 8787` | `LOCAL-AI`

- **Remote links** (stage 12): with one or two remote hosts each gets a segment, `MAC: UP`,
  `VPS: DOWN` (`UP` while one of its panes is connected, `DOWN` when all of them are reconnecting,
  `-` without panes; the mac host follows the reverse tunnel when the hub runs one). With three or
  more remote hosts one calm summary replaces them, `REMOTE: 2/3 UP` over the hosts that have panes
  (`REMOTE: -` when none has), and its tooltip lists every host; the segment shrinks with an ellipsis
  before anything else, so the bar never overflows. A config without remote hosts shows no link.

- Targets are the folders of cyber-base's `targets/` (`QMUX_TARGETS_DIR` > `targetsDir` >
  `QMUX_CYBER_BASE` / `cyberBaseDir` + `/targets` > `E:/bugbounty/targets`). Only `scope.txt` and
  `rules.md` are read; `headers.json`, `tokens.json` and `.env` are never opened.
- The active target is shared by every client and kept in `run/target.json`.
- New panes in a bugbounty workspace open in the target's folder (PC) or in
  `macTargetsDir/<target>` (Mac), with `QMUX_TARGET` and `QMUX_MAX_RPS` set. RPS follows cyber-base:
  the limit in `rules.md` minus one, 1 by default. qmux shows and passes the limit; the tools enforce it.
- The Scope tab in the drawer shows the numbers of `scope.txt` and `rules.md` and checks a host or URL
  with cyber-base's own `app/lib/scope.js` (a built-in port of it when cyber-base is absent).
- Status lights probe loopback only (`probes` in `config.json`; `"probes": false` turns them off).

#### Quiet Burp feed

The `Burp` drawer tab shows a quiet feed of Burp's proxy history, read from Burp's official MCP
server on `127.0.0.1:9876` (`"burp": false` in `config.json` turns the channel off). It runs only
while the tab is open in a bugbounty workspace with a target selected, so a general workspace makes
no Burp traffic at all.

- The feed keeps only in-scope requests (cyber-base's `scope.js`), drops static assets and collapses
  repeats of the same endpoint; `4xx`, `5xx` and auth requests are flagged. Header values are masked
  and bodies redacted before anything reaches the browser.
- Select a request for three actions: **Send to Repeater** (Burp MCP `create_repeater_tab`),
  **Save as evidence** (writes the redacted request/response under `targets/<target>/findings/evidence/`),
  and **BOLA diff** -- runs cyber-base's `bola_diff.auditEndpoint` for accounts A/B and unauthenticated
  using `targets/<target>/tokens.json` (`{ "A": ..., "B": ... }`). The tokens stay on the hub and never
  reach the browser; the action is hidden when `rules.md` is manual-only, and reports clearly when
  `tokens.json` is missing.

#### Signals

The `Signals` drawer tab pins hits from the output of every pane in a bugbounty workspace, `[PC]` and
`[MAC]` alike, using cyber-base's own `app/lib/signalListener.js` patterns (a built-in copy when
cyber-base is absent): secret leaks, exposures, CORS, GraphQL introspection, cloud buckets, open
redirects, 5xx, API / admin / auth surface. BOLA diff results of `LIKELY_BOLA` and `UNAUTH_ACCESS`
land there too. General workspaces never feed it.

- Lines are stripped of ANSI codes and masked before they leave the hub (a leaked key shows as `****`).
- Most severe first; a red badge on the tab and on the `drawer` button counts unread hits.
- Click a row to jump to the pane it came from. `Clear` empties the board for every client; a new
  target starts a fresh board.

#### Pane captures (`Ctrl+Shift+S`)

`Ctrl+Shift+S` saves the active pane (screen plus up to 2,000 lines of scrollback) as plain, redacted
text. A bugbounty pane goes to `targets/<target>/findings/evidence/pane-<time>-<id>.txt`; any other
pane to `run/snapshots/`. The status line shows the relative file name. The browser's own "save page"
shortcut is blocked while qmux has focus.

#### Shortlist hand-off (Mac -> PC)

`Sync shortlist from the Mac` in the Scope tab copies `<macTargetsDir>/<target>/shortlist.json` from
the Mac to `targets/<target>/recon/shortlist.json`. It is strictly one way: one read-only ssh command
(`BatchMode`, known hosts only, no stdin, no forwarding); nothing is sent to the Mac, and
`headers.json` / `tokens.json` never leave the PC. The file must be valid JSON of at most 2 MB; it is
written atomically and only when it changed, and every client sees "shortlist.json synced".
`"shortlist": { "pollMs": 0 }` in `config.json` keeps it manual; a value of 60000 or more syncs on a
timer while a target is active.

Press `Ctrl+B`, let go, then one key (`PREFIX` lights up in the status line):

| Key | Action |
| --- | --- |
| `%` / `"` | Split left / right, top / bottom |
| arrows, `o` | Move to the pane in that direction / the next pane |
| `z` | Zoom the pane in and out (the same toggle as `resize-pane -Z`; the zoom button in a pane's title bar zooms that pane) |
| `q` | Pane numbers: a large number (the pane's index in the window, from 0) on every pane of the current window; a digit jumps to that pane, any other key or `display-panes-time` (1 s) closes them (`display-panes`) |
| `f` | Find a window: type a pattern, `Enter` searches window names, pane titles and every pane's screen text (`find-window`); the matches open in a sheet with masked snippets. `j`/`k` or arrows move, `Enter` goes there, `q`/`Esc` leaves |
| `r` | Reload `run/qmux.conf` (`reload-config`): good lines run, bad ones are listed with their line numbers |
| `Ctrl+S` | Save the layout to `run/session-state.json` (`save-layout`): windows, splits, profile names and window options only, never pane text (see "Saving and restoring the layout" below) |
| `Ctrl+R` | Restore the saved layout (`restore-layout`) into a hub with no windows; with windows open it refuses and tells you about `restore-layout -a` |
| `x` | Close the pane (answer `y`) |
| `&` | Close the window and every pane in it (answer `y`; `kill-window`) |
| `c`, `n`, `p`, `0`-`9` | New window, next, previous, go to window (`base-index` applies). A window marked `#` had output, `~` went silent (`monitor-activity` / `monitor-silence`, see below); going to it clears the mark |
| `l` | Last window: back to the window shown before this one (`last-window`); again goes back |
| `;` | Last pane: back to the pane that was active before in this window (`last-pane`) |
| `,` | Rename the window: a prompt line pre-filled with its name, `Enter` renames (`rename-window`), an empty name follows the active pane's title again, `Esc` cancels. A double click on a window in the sidebar opens the same prompt |
| `!` | Break the pane out into a window of its own (`break-pane`) |
| `(` / `)` | Previous / next workspace that has windows (`switch-client -p` / `-n`); qmux's workspaces are tmux's sessions |
| `s` / `w` | Choose tree: every workspace, window and pane with a live, masked preview of the selected pane (`s` opens the current workspace, `w` the current window). `j`/`k` or arrows move, `h`/`l` close / open, `Enter` goes there, `x` closes the pane or window (answer `y`), `q`/`Esc` leaves; click selects, double click goes |
| `Space` | Next layout (`even-horizontal`, `even-vertical`, `main-horizontal`, `main-vertical`, `tiled`) |
| `{` / `}` | Swap the pane with the previous / next one |
| `:` | Command prompt (see below) |
| `/` | Search the pane: `Enter` next, `Shift+Enter` previous, `Esc` closes |
| `[` | vi copy mode with a visible copy cursor (see below); `y` / `Enter` copy and leave, `q` / `Esc` leave |
| `]` | Paste the newest paste buffer into the active pane (no Enter is pressed) |
| `#` | Choose a paste buffer: newest first, masked first lines; `j`/`k` or arrows move, `Enter` pastes into the active pane, `d` deletes, `q`/`Esc` leaves; click selects, double click pastes |
| `P` | Popup: a floating terminal in the middle of the page (`display-popup`, see below). Inside it, `Ctrl+B Esc`, `Ctrl+B x` or `Ctrl+B P` closes it |
| `d` | Detach this page; panes keep running, `Enter` attaches again |
| `?` | Key help |
| `Ctrl+B` | Send `Ctrl+B` to the program |

Selecting text with the mouse copies it at once. `Ctrl+Shift+C` and `Ctrl+Shift+V` copy and paste
(also in copy mode; a paste leaves copy mode first); `Ctrl+Shift+S` captures the active pane.

Terminal ergonomics (stage 14.3): `set -g theme paper-light` (or `warm-dark`, the default,
`slate-dark`, `high-contrast`) recolours every page and pane at once; `set -g font-size 15` sets the
default font size (10-24). With a terminal focused, `Ctrl+=` / `Ctrl+-` change the font size of every
pane in this browser only (kept in localStorage), `Ctrl+0` goes back to the hub's `font-size`; the
page never zooms. `http://` / `https://` links in a pane (and OSC 8 hyperlinks) are underlined on hover
and open in a new tab only with `Ctrl+Click` (`Cmd+Click` on macOS); a plain click still selects.
Other schemes (`javascript:`, `data:`, `file:` ...), links with `user:pass@`, control characters, over
2048 characters, or qmux's own `?t=` token URL never open.

`Ctrl+Shift+V` into a `[PC]` pane pastes as before. When the paste reaches a remote pane (stage 13:
the active pane is on `[MAC]`, `[VPS]`, ..., or it is in a synchronized window with any remote pane)
the page hands the clipboard text to the hub as a send-to-pane without Enter: control characters
are dropped, several lines go in as one bracketed paste when the program asked for it (else they
are joined with spaces), at most 16 kB. If `redact.js` finds a secret for a remote pane, nothing is
written until you pick **Send masked**, **Send as is** or **Cancel** (the same sheet as
send-to-pane). When the browser refuses to read the clipboard the status line says `paste blocked
by the browser`. While a popup is open the paste goes into the popup.

#### Copy mode and paste buffers

`Ctrl+B [` stops the pane's input and puts a block cursor on the terminal cursor (or on the last
visible row when you had scrolled up). The status line shows `[row/rows]`, `VISUAL` / `VISUAL LINE`
and a typed count.

| Key | Action |
| --- | --- |
| `h` `j` `k` `l`, arrows | Move (a count first repeats: `5j`, `3w`) |
| `w` `b` `e` / `W` `B` `E` | Next word, word start, word end; the capital ones take blank-separated words |
| `0` `^` `$` | Line start, first non-blank, line end |
| `f` `F` `t` `T` + a character, `;` `,` | To that character on the line; repeat; repeat the other way |
| `g` / `G`, `Home` / `End` | Top / bottom of the history |
| `H` `M` `L` | Top, middle, bottom of the screen |
| `Ctrl+u` / `Ctrl+d` | Half a page up / down |
| `Ctrl+b` / `Ctrl+f`, `PgUp` / `PgDn` | A page up / down (`Ctrl+b` only when the prefix is not `C-b`) |
| `Ctrl+y` / `Ctrl+e` | Scroll a line up / down |
| `/` / `?`, `n` / `N` | Search down / up in the prompt line (`Enter` finds, an empty pattern repeats the last one; a capital letter makes it case-sensitive; wraps around), next / previous match |
| `v` or `Space` / `V` | Select characters / whole lines (again: stop selecting); `o` jumps to the other end |
| `y` / `Enter` | Copy the selection (no selection: a mouse selection, else the visible screen) to the clipboard and a paste buffer, and leave |
| `q` / `Esc` / `Ctrl+c` | Leave |

A mouse drag inside copy mode is copied too and becomes a paste buffer, as does `Ctrl+Shift+C`.

Paste buffers live in the hub's memory only (never on disk): the last 20, at most 64 kB each,
named `buffer0`, `buffer1`, ... (`set-buffer -b name` picks a name). Every page sees the same list.
The page only ever gets a buffer's name, size, line count and its first line masked by `redact.js`;
the text stays on the hub until a paste writes it into a pane. A paste works like send-to-pane:
control characters are dropped, no Enter is pressed, and a multi-line buffer goes in as one bracketed
paste when the program asked for it (else its lines are joined with spaces). A buffer that holds a
secret goes into a remote pane (`[MAC]`, `[VM]`, `[VPS]`, ...) only after you pick **Send masked** or **Send as is** (or `Cancel`),
the same sheet as send-to-pane; the CLI and the prompt need `--mask` or `--raw`.

#### Synchronized panes (`synchronize-panes`)

`Ctrl+B :` `setw synchronize-panes` (or `qmux setw synchronize-panes on`) turns tmux's window option
on for the current window: whatever you type into one of its panes goes to every live pane of that
window (exited and reconnecting panes are skipped). Run it again (no value) to toggle it off, or give
`on` / `off`; `-t` names another window. The flag lives on the window in the shared layout, so every
page sees it. The status line shows a chip for the current window, and the sidebar a mark next to
the window, by the hosts its panes run on (labels from `hosts`, stage 12):

| panes on | status line chip | sidebar |
|---|---|---|
| one host (all `[PC]`, all `[VPS]`, ...) | **SYNC** (green) | `S` |
| two hosts: `[PC]` and one remote host | **SYNC [PC+MAC]**, **SYNC [PC+VPS]** (warning colour) | `S!` |
| two remote hosts, no `[PC]` | **SYNC [MAC+VPS]** (labels in `hosts` order; warning) | `S!` |
| more than two hosts | **SYNC [MIXED]** (warning) | `S!` |

A warning means every key reaches more than one machine; the chip's tooltip names them all.

There is no default key (tmux has none either); bind one if you like, for example
`bind S setw synchronize-panes`.

Typed keys are not scanned for secrets, the same as typing into a single pane. Text that qmux writes
for you is: `send-keys`, `paste-buffer` (`Ctrl+B ]`, `Ctrl+B #` and the commands) and send-to-pane
aimed at a pane of a synchronized window reach every live pane of it, and if any remote pane (any
host but `[PC]`) among them would get text that `redact.js` masks, the whole send waits for one
choice: **Send masked**, **Send as is** or **Cancel** in the page, `--mask` or `--raw` in the CLI and
the prompt. Nothing is written to any pane before that choice. **Send masked** / `--mask` masks the
text for the remote panes only; the `[PC]` panes get it as is, the same as a single `[PC]` pane always
does. **Send as is** / `--raw` is logged on the hub with every remote pane that got the unmasked text,
by label (`[VPS] pane 4`, never the text). A `[PC]`+`[VPS]` window works the same way.

#### Activity and silence (`monitor-activity`, `monitor-silence`)

Two more window options, like tmux's, mark a window that is **not** the current one:

- `setw monitor-activity on` (no value toggles, `off` / `-u` turns it off): the window gets a `#` as
  soon as one of its panes writes output while another window is shown.
- `setw monitor-silence 30` (whole seconds, 1-86400; `0` or `-u` turns it off): the window gets a `~`
  when none of its panes wrote anything for 30 seconds (counted from its last output, from when you
  left it, or from when the option was set, whichever is latest). Handy for "tell me when the build
  stops scrolling".

`-t` names another window, as for `synchronize-panes`. The marks show after the window's name in the
status line (`1:build#`, `2:scan~`, tmux style), in the sidebar next to the window, and in
`list-windows`. The hub decides them (from the pane output times it already keeps), so every page
shows the same marks. A mark stays until the window becomes the current one (`select-window`, a click
in the sidebar, `Ctrl+B n` / `p` / `0`-`9`, any page) or the option is turned off. The current window
never gets a mark. `showw` prints all three window options.

#### Piping a pane to a file (`pipe-pane`)

`Ctrl+B :` `pipe-pane build` (alias `pipep`; or `qmux pipe-pane -t 3 build`) appends everything the
current pane (or `-t pane`) prints from now on to **`<run folder>/pipes/build.log`** (`run/pipes/`
unless the hub runs with `--run-dir`). Without a name the file is `pane-<id>-<time>.log`. The same
command again stops it (a toggle, like tmux); `-o` only starts a pipe and never stops one. The pipe
also stops when the pane exits or is closed. The pane's title bar shows a small **PIPE** mark while it
is piped (its tooltip names the file), and `list-panes` adds `(piped)`.

What reaches the disk, and what does not:

- **Masked, line by line, before writing.** The output is decoded, stripped of ANSI escape sequences
  (colours, cursor moves, titles) and cut into lines; every line goes through `redact.js` (Bearer and
  other `Authorization` values, cookies, API key headers, JWTs, AWS / GitHub / Stripe / Google /
  OpenAI-style keys) and private key blocks are replaced from their `BEGIN` to their `END` line. A
  partial line waits for its line break (and is written, masked, when the pipe stops), so a token that
  arrives in two pieces is still masked whole. Runs of blank lines become one.
- **One file, a bare name.** The name is a plain file name: `A-Z a-z 0-9 _ . -`, no folder, no `..`,
  not starting with `.` or `-`, at most 100 characters, not a Windows device name (`nul`, `com1`, ...);
  `.log` is added when missing. Anything else is refused, and nothing but that one file in the
  `pipes` folder is ever opened. A name in use by another pipe is refused; an existing file is
  appended to.
- **No command.** tmux pipes the output into a shell command; qmux never runs one. An extra word, or a
  "name" like `'cat >> ~/out'`, is refused (so are tmux's `-I` / `-O`).
- **50 MB per file.** When a file reaches 50 MB the pipe writes one last line
  (`[qmux] pipe-pane stopped: pipes/<name> reached the 50 MB cap`), stops itself and logs it on the
  hub. A file that is already at the cap is not reopened; pick another name.
- **The page learns the pane id and the file name only**, never the folder or the text. Command
  replies name `pipes/<name>` relative to the run folder.

#### Popups (`display-popup`)

`Ctrl+B P` (or `Ctrl+B :` `display-popup`, alias `popup`) opens a temporary terminal floating in the
middle of the page, 80% wide and 60% high by default: `-w` / `-h` take a percentage of the page
(`70` or `70%`), clamped to 20-95. It starts a **new pane from a `config.json` profile**, by name:
`-p <profile>`, by default the current pane's profile (else `defaultProfile`). There is no shell-command
argument like tmux's: an extra word is refused, an unknown profile too. One popup at a time.

- **Keys:** while the popup is open every key goes to the program inside, `Esc` included (vim, less).
  The prefix still works for closing: `Ctrl+B Esc`, `Ctrl+B x` or `Ctrl+B P` closes the popup;
  `Ctrl+B Ctrl+B` sends the prefix into it, and `?`, `:` and `d` work as usual. Other prefix keys
  wait until the popup is closed (they would act on the window behind it). The **x** button in the
  popup's title bar closes it too. Focus then goes back to the pane that had it.
- **Exit:** with `-E` the popup closes when its program exits. Without `-E` it stays open showing
  `exited (code)`, like tmux, until you close it. Either way the hub closes the pane: nothing is left
  behind.
- **Visibility:** the popup belongs to the hub, like the layout, so **every connected page shows it**
  (a page that connects later too) and any of them can close it. It stays open when pages
  disconnect. `qmux popup` from the CLI therefore opens it on every connected page; with no page
  connected it is refused (`no browser page is connected`).
- **Not a window pane:** the popup pane is never placed in a window (and never adopted into one).
  `list-panes` and `choose-tree` do not show it; `list-panes -a` lists it last, marked `(popup)`.
  Commands that move panes between windows (`split-window`, `select-pane`, `swap-pane`, `resize-pane`,
  `break-pane`, `join-pane`) refuse it; `send-keys`, `paste-buffer`, `capture-pane` and
  `kill-pane -t <id>` work on it like on any pane, with the same remote secret rule.

#### Saving and restoring the layout (`save-layout`, `restore-layout`)

Stage 13, in the spirit of tmux-resurrect. `Ctrl+B Ctrl+S` (or `save-layout`, or `qmux save-layout`)
writes `run/session-state.json`; after a hub restart `Ctrl+B Ctrl+R` (or `restore-layout`) opens the
same windows and splits again with **new** panes. The programs, their output and their history are
not brought back: only the shape of the session.

- **What is saved:** the workspace names, every window's name, workspace, split tree (direction and
  sizes), active pane, zoom, preset layout name and window options (`synchronize-panes`,
  `monitor-activity`, `monitor-silence`), each pane's `config.json` **profile name** and host id
  (`pc`, `mac`, `vps`, ...), the current window, and the options `base-index` and `mouse`.
- **What is never saved:** pane output, scrollback, pane titles, command history, paste buffers,
  pipe-pane files, tokens, folders, ssh targets, ports, identity files or any other connection
  detail. Window names are masked with `redact.js` first; a name that looks like a path (`/`, `\`,
  `..`, `C:` or `~` at the start) or has control characters is left out (the save says so). A popup is
  never saved.
- **Written atomically:** a temp file next to it, then a rename; a failed save leaves the old file as
  it was.
- **Read strictly:** at most 256 kB, a plain file (no folder or link), and a strict schema: an unknown
  key anywhere, a profile / workspace name that is not a plain word (letters, digits, `_ . -`, no
  `..`, so never a path), a host that is not a host id, a bad window name, more than 64 windows or 128
  panes, or a wrong type refuses the **whole** file (`run/session-state.json refused (...); nothing
  restored`).
- **Profiles by name only:** a restore starts `config.json` profiles, picked by the saved name, like
  `new-window`. A pane whose profile is not in `config.json` any more, or whose profile now runs on
  another host than the saved one, is skipped; a window whose workspace is not defined is skipped
  whole. Every skip is listed in the answer (`skipped: window 1 (editor) pane 1: profile zsh is not in
  config.json`).
- **The restore rule:** into a hub with **no windows** everything comes back, including the current
  window, `base-index` and `mouse`. With windows open, `restore-layout` **refuses** and opens nothing
  (`2 windows open; nothing restored. restore-layout -a adds the saved windows after them`).
  `restore-layout -a` **appends** the saved windows after the open ones and changes nothing that is
  open: no pane is closed, the current window stays, and the saved options are not applied. More than
  64 windows in all is refused.
- **Keys:** `Ctrl+S` and `Ctrl+R` after the prefix are checked before the plain letters, so they never
  run `s` (choose-tree) or `r` (reload-config). The page swallows every key after the prefix
  (`preventDefault`), so the browser's own `Ctrl+S` (save page) and `Ctrl+R` (reload) do not run.
  Without the prefix `Ctrl+S` / `Ctrl+R` still go to the program (XOFF, shell history search). They
  are fixed keys (`bind-key` takes one printable character). With a prefix of `C-s` or `C-r` that key is
  the prefix itself; use `save-layout` / `restore-layout` from `Ctrl+B :` then. While a popup is open
  they wait, like the other prefix keys.

### Commands: `Ctrl+B :`, the `qmux` CLI and `qmux.conf`

One engine (`src/commands.js`) runs tmux-style commands from three places, with the same rules:

- **`Ctrl+B :`** opens a prompt at the bottom of the page. `Tab` completes a command name (then layout
  and option names), `Up` / `Down` walk the history (kept in this browser), `Enter` runs, `Esc` cancels.
  A one-line answer shows in the status line; longer output (`ls`, `list-keys`, `list-commands`)
  opens in a scrollable sheet.
- **`qmux <command>`** from a PC terminal talks to the running hub:

  ```
  qmux ls
  qmux list-panes -a
  qmux split-window -h -p 30
  qmux send-keys -t 3 "dir" Enter
  qmux capture-pane -p -t 3
  qmux select-layout tiled
  qmux set-buffer "ls -la"
  qmux list-buffers
  qmux paste-buffer -t 3
  qmux setw synchronize-panes on
  qmux setw -t 2 monitor-activity on
  qmux setw -t 2 monitor-silence 30
  qmux show-window-options
  qmux pipe-pane -t 3 build
  qmux popup -E -w 70 -h 50 -p pwsh
  qmux find-window -C "npm test"
  qmux display-panes
  qmux reload-config
  qmux save-layout
  qmux restore-layout -a
  ```

  `qmux` without arguments (or with `--port` / `--no-open` / `--run-dir`) still starts the hub. The CLI
  reads the token from `QMUX_TOKEN` or `run/hub.json` (`QMUX_RUN_DIR` for another run folder,
  `QMUX_PORT` for another port), never from an argument, and sends it in a header to `127.0.0.1` only.
- **`run/qmux.conf`** (or the file in `QMUX_CONF`) runs once when the hub starts: one command per line,
  `#` comments, `'single'` and `"double"` quotes. A bad line is logged with its number and the rest
  still runs. `source-file extra.conf` reads another bare `*.conf` name from the run folder; any other
  path is refused. **`reload-config`** (`Ctrl+B r`, stage 13; tmux users bind `r` to `source-file`)
  runs the same file again while the hub is up: the answer is `qmux.conf reloaded: 5 commands`, or a
  first line `qmux.conf reloaded: 4 commands, 2 bad lines` followed by each bad line as
  `qmux.conf:<line>: <error>` (a sheet in the page, stderr in the CLI, the hub's log too). A missing,
  too big (over 64 kB) or not-a-file conf only gets an answer; nothing a conf holds can stop the hub,
  and a conf that reloads itself stops at 4 levels. Like tmux it adds to what is set: an option or
  binding the file no longer names keeps its value.

  ```
  # run/qmux.conf
  set -g base-index 1
  set -g history-limit 10000
  bind m select-layout main-vertical
  bind T split-window -h pwsh
  ```

`list-commands` prints every command. The main ones: `list-sessions` (`ls`), `list-windows`,
`list-panes`, `list-keys`, `new-window`, `split-window`, `rename-window`, `kill-pane`, `kill-window`,
`select-window`, `select-pane`, `select-layout`, `next-layout`, `previous-layout`, `swap-pane`,
`rotate-window`, `resize-pane`, `break-pane`, `join-pane`, `last-window`, `last-pane`, `swap-window`,
`move-window`, `switch-client`, `send-keys`, `capture-pane`, `set-option`,
`show-options`, `bind-key`, `unbind-key`, `source-file`, `choose-tree`, and the paste-buffer commands
`list-buffers` (`lsb`), `show-buffer` (`showb`) `[-b name]`, `set-buffer` (`setb`) `[-a] [-b name] data`,
`paste-buffer` (`pasteb`) `[-d] [-b name] [--mask|--raw] [-t pane]`, `delete-buffer` (`deleteb`)
`[-b name]` and `choose-buffer`, and the window options `set-window-option` (`setw`)
`[-u] [-t window] synchronize-panes [on|off]`, `monitor-activity [on|off]`, `monitor-silence <seconds>`
and `show-window-options` (`showw`) `[-t window] [option]`, `pipe-pane` (`pipep`) `[-o] [-t pane] [name]`,
and `display-popup` (`popup`) `[-E] [-w percent] [-h percent] [-p profile]`.
Stage 13 adds `display-panes` (`displayp`) `[-d milliseconds]` (the pane numbers of `Ctrl+B q`; the
CLI prints `index: %id [HOST] title`), `find-window` (`findw`) `[-C] [-N] [-T] [-i] match`,
`reload-config`, `save-layout` and `restore-layout [-a]` (see "Saving and restoring the layout").
`find-window` searches window names (`-N`), pane titles (`-T`) and the panes' screen text (`-C`; none of
the three means all of them): a plain substring, or a glob with `*` and `?`, case-insensitive unless
the pattern has a capital letter (`-i` always ignores case; `-r` regular expressions are refused). The
screen text is the hub's masked copy (the choose-tree preview's: `redact.js` plus private keys), and
names and titles are masked too before matching, so a search never shows, or confirms, a secret. At
most 5 lines per pane and 200 matches, each a snippet of at most 160 characters. The page opens a
sheet of the matches; the CLI prints `index: %pane [HOST] kind: snippet`; nothing matching is an error.
`-d` (stage 13, like tmux) never changes the current window or the active pane: `split-window -d -t
<pane in another window>` splits that window and leaves every page where it was, and so do
`new-window -d`, `break-pane -d` and `join-pane -d` (the destination window keeps its active pane).
`resize-pane -Z [-t pane]` is the same toggle as `Ctrl+B z`: zooming in zooms the target pane (it
becomes its window's active pane) without changing the current window; a window with one pane
answers `zoom needs two panes in the window`.
Stage 14 adds tmux's navigation commands. `last-window` (`last`, `Ctrl+B l`) and `last-pane` (`lastp`,
`Ctrl+B ;`) `[-t window]` go back to the window / pane that had the focus before (the shared layout
remembers them, so every page and the CLI agree; `no last window` / `no last pane in window N` when
there is none). `swap-window` (`swapw`) `[-d] [-s window] [-t window]` trades the two windows' indexes
(`-s` and `-t` default to the current window); like tmux the current index stays current, so without
`-d` the window that moved in is shown, and with `-d` the `-s` window stays current at its new index
(`swap-window -d -t -1` moves the current window one place left). `move-window` (`movew`) `[-d] [-s
window] [-t index]` moves a window to an index (`base-index` applies; default: the end); the windows
between shift by one, since qmux window indexes never have gaps (`movew -r` has nothing to renumber).
Without `-d` the moved window becomes current. `switch-client` (`switchc`) `[-n|-p|-l] [-t workspace]`
goes to the next / previous workspace that has windows (`Ctrl+B )` / `(`, wrapping), the last
workspace (`-l`) or a named one; it shows the last window when that is in the workspace, else the
workspace's first window. Window targets also take tmux's `!` (the last window) and `+` / `-` / `+n` /
`-n` (counted from the current window, wrapping).
`select-pane -T title [-t pane]` pins a pane title (at most 120 characters, control characters removed,
masked by `redact.js`): the shell's own titles (OSC 0 / 2) no longer replace it, the active pane does not
change, and the title bar shows a quiet `pin` tag (tooltip: title set with select-pane -T).
`select-pane -T ''` unpins it: the shell's last title comes back (or the profile's label).
`clear-history` (`clearhist`) `[-t pane]` drops the pane's scrollback on the hub (reconnects,
`capture-pane` and `find-window` no longer see the old lines) and on every open page; the visible
screen stays, as in tmux.
`list-windows` marks a synchronized window with `(synchronized)` and a flagged one with `#` / `~` after
its name; `list-panes` marks a piped pane `(piped)`. Panes are named by id (`3` or `%3`), windows by index (`1`, `:1`) or
`@id`. `choose-tree [-s|-w]` opens the tree of `Ctrl+B s` / `w` from the prompt or a bound key; from
the CLI (`qmux choose-tree`) it prints the tree as text. `choose-buffer` likewise opens the list of
`Ctrl+B #` in the page and prints the list in the CLI. Without `-b` a buffer command takes the newest
buffer; `paste-buffer -d` deletes the buffer after pasting.

Safety rules:

- **No OS programs.** There is no `run-shell`, `if-shell` or `respawn-pane`; new panes start only
  `config.json` profiles, picked by name. `display-popup` takes a profile too (`-p`), never a command.
- **Safe options only:** `prefix` (`C-<letter>`), `history-limit` (100-50000), `mouse` (`on` / `off`),
  `base-index` (0-9), `escape-time` (0-5000), `display-panes-time` (100-10000 ms, default 1000;
  stage 13), `font-size` (10-24, default 14) and `theme` (`warm-dark`, `slate-dark`, `high-contrast`
  or `paper-light`; stage 14.3). Anything else is refused.
- **Bindings** use the prefix table only and must parse; a binding that holds a secret is refused.
- **`send-keys`** to a remote pane (`[MAC]`, `[VM]`, `[VPS]`, ...) refuses text that `redact.js` would
  mask unless `--mask` (send it masked) or `--raw` (send it as is, logged) is given; the error names
  the label (`pane 4 is [VPS] and the text holds a secret ...`).
- **`capture-pane`** without `-p` saves to disk like `Ctrl+Shift+S`; every answer is redacted.
- **Paste buffers** never touch the disk (`save-buffer` and `load-buffer` are refused). `list-buffers`,
  `show-buffer` and the page's list show masked text only. `paste-buffer` into a remote pane refuses a
  buffer `redact.js` would mask unless `--mask` or `--raw` (logged, without the text) is given.
  `set-buffer` lines are never saved in the prompt's history (`localStorage`), however the command
  word is quoted.
- **`pipe-pane`** writes one file only, `pipes/<bare name>.log` in the run folder, with every line
  ANSI-stripped and masked (`redact.js` plus private key blocks) before it is written, at most 50 MB;
  it never runs a command. Bad names and extra words are refused.
- **Window options:** `synchronize-panes`, `monitor-activity` (`on` / `off`) and `monitor-silence`
  (0-86400 whole seconds) only; anything else is refused. In a synchronized
  window `send-keys`, `paste-buffer` and send-to-pane apply the remote rule above to every remote pane
  they reach: one secret for any of them refuses the whole send unless `--mask` (masked for remote
  panes, as is for `[PC]` panes) or `--raw` (logged with every remote pane it reached) is given.
- **The choose-tree preview** is built on the hub from the pane's screen rows only, masked
  (`redact.js` plus private keys, even one whose first line scrolled off), at most 8 kB, and at most one
  request per page every 150 ms. Unmasked text never reaches the page.
- **`save-layout` / `restore-layout`** take no file argument: `run/session-state.json` only, structure
  and profile names only (no pane text, history, titles, buffers or connection details), schema-checked and
  size-capped on load; a restore starts `config.json` profiles by name and never closes an open pane.
- **The CLI endpoint** (`POST /api/cmd`) answers loopback peers only and takes the token from the
  `X-Qmux-Token` header only, never a cookie or the URL.

## Tests

```
npm test
```

The security suite checks that requests without a token, with a wrong token, from a foreign `Host`
or from a foreign `Origin` are rejected, over both HTTP and WebSocket, and that the hub listens on
loopback only. The target suite checks that `hello`, `status` and `target` messages never carry
config, API keys, `.env` values or folder paths, and that unknown or unsafe target names are refused.

## Layout

| Path | Purpose |
| --- | --- |
| `src/server.js` | Hub entry point: HTTP, static files, WebSocket upgrade |
| `src/security.js` | Token, `Host`/`Origin` checks, security headers |
| `src/ws.js` | Minimal RFC 6455 WebSocket server |
| `src/panes.js` | Pane registry: metadata, state rules, title and notification scanning, remote-host reconnects |
| `src/remote.js` | ssh command lines for remote panes (every host), tmux sessions and the Mac tunnel; transport bind rules |
| `src/hosts.js` | Hosts model: `pc` plus `hosts[]` / the legacy `mac` block, validation, the compatibility rule, ssh options per host, the browser-safe host list |
| `src/tunnel.js` | Reverse-tunnel supervisor (`mac.tunnel`) |
| `src/pty.js` | Node side of the ConPTY bridge |
| `src/screen.js` | Hub-side screen per pane (headless xterm.js): snapshots and query answers |
| `src/targets.js` | Targets folder: listing, `rules.md` limits, scope counts, host checks, what a browser may see |
| `src/scope.js` | Scope matcher: cyber-base's `scope.js` when present, a faithful built-in port otherwise |
| `src/status.js` | Loopback status probes for Burp, Burp MCP, cyber-base and a local AI server |
| `src/interlock.js` | Leak interlock: `hello`, `status`, `target`, `burp`, `bola`, `signals`, `captured` and `shortlist` messages carry no config, keys, `.env`, paths or unmasked secrets |
| `src/signals.js` | Signals board: cyber-base's `signalListener.js` over bugbounty pane output and BOLA hits, masked lines |
| `src/capture.js` | `Ctrl+Shift+S` pane capture: redacted plain text into evidence or the run dir |
| `src/handoff.js` | One-way Mac -> PC `shortlist.json` hand-off: read-only ssh, size and JSON checks, atomic write |
| `src/burp.js` | Burp MCP client (loopback JSON-RPC) and the quiet-feed filter: in-scope, non-static, de-duplicated, masked |
| `src/bola.js` | BOLA runner: cyber-base's `bola_diff.auditEndpoint` with the target's A/B tokens, kept on the hub |
| `src/commands.js` | tmux command engine shared by `Ctrl+B :`, the CLI and `qmux.conf`: tokenizer, getopt, commands, safe options, bindings |
| `src/cli.js` | `qmux <command>`: sends the words to the running hub (`POST /api/cmd`) and prints the answer |
| `src/buffers.js` | Paste buffers: the in-memory ring (20, 64 kB each), masked previews, the remote-host paste rule |
| `src/session.js` | `save-layout` / `restore-layout`: the safe session state, its strict schema, the restore plan, the atomic write |
| `src/redact.js` | Masks secret headers, cookies, JWTs and key formats in text that leaves a pane |
| `bridge/conpty.py` | Windows pseudo console bridge (Python `ctypes`, standard library only) |
| `config.json` | Port, transport, prefix, `mac` (ssh alias, tunnel; or `hosts`, see [Hosts](#hosts)), profiles (`pwsh`, `cmd`, `bash`, `zsh`, `zsh-tmux`), workspaces (`general`, `bugbounty`, with `macCwd`), `cyberBaseDir`, `targetsDir`, `macTargetsDir`, `probes`, `burp`, `shortlist` |
| `public/layout.js` | Window and split model shared by the hub and the browser |
| `public/keys.js` | Prefix, default key commands, prefix `Ctrl+S` / `Ctrl+R`, copy-mode, choose-buffer, display-panes, find-window and `Ctrl+Shift+S` keys |
| `public/ui.js`, `public/app.js` | Browser client: helpers and the page itself |
| `public/tree.js` | Choose-tree model (`Ctrl+B s` / `w`, `choose-tree`): rows, moves, open / close, jump targets |
| `public/copymode.js` | vi copy mode model: word / line / page motions, counts, `f`/`t`, smart-case search, `v` / `V` ranges |
| `public/theme.css` | Look and feel |
| `test/` | Node test runner suites |
| `docs/` | Roadmap, protocol, design and Mac setup ([MAC.md](docs/MAC.md)) |

## Security notes

- The token lives in `run/hub.json` (git-ignored) and changes on every hub start.
- Content Security Policy forbids inline scripts, framing qmux and foreign connections; it may frame
  only `http://127.0.0.1:*` and `http://localhost:*` (the Preview tab).
- The hub binds to `127.0.0.1`, plus the PC's Tailscale address in tailscale mode; anything else
  (`0.0.0.0`, a LAN address) is refused before listening.
- Do not expose the port with `GatewayPorts`; the tunnel must stay loopback-to-loopback.
- ssh to the Mac and every other remote host uses keys only and known hosts only (`BatchMode`,
  `StrictHostKeyChecking`), and forwards nothing to them (no agent, no X11, no local commands).
- ssh's own error lines (for example "Could not resolve hostname <alias>") appear inside the pane like
  any other output, so a pane can show the host alias; use aliases from `~/.ssh/config` rather than
  raw addresses in `target`.
- A host's ssh `target`, `port`, `identityFile`, `targetsDir` and `tunnel` never reach the browser:
  hosts are sent as `{ id, label, color, kind }` only, and the leak interlock refuses anything more.
- Target secrets (`headers.json`, `tokens.json`, `.env`) are never read by qmux and never sent to the
  browser or the Mac; the browser sees target names, scope counts and `automatedAllowed`, `maxRPS`, `notes`.
- `pipe-pane` files (`run/pipes/*.log`, git-ignored) hold pane output masked line by line by
  `redact.js` (plus private key blocks), never raw; masking is pattern-based, so treat them as you
  would a terminal log and delete them when done.
- Paste buffers live in the hub's memory only (20 buffers, 64 kB each, gone when the hub stops);
  lists, previews and `show-buffer` are masked, and `set-buffer` lines never enter the prompt history.
- Pastes and sends into a pane on any remote host (`[MAC]`, `[VM]`, `[VPS]`, ...) that would carry a
  secret need an explicit choice (masked / as is / cancel; `--mask` / `--raw` in the CLI). In a
  synchronized window this covers every remote pane the send reaches. Since stage 13 a
  `Ctrl+Shift+V` clipboard paste that reaches a remote pane takes the same path (the hub's
  send-to-pane check); typed keys and clipboard pastes into `[PC]`-only panes are not scanned.
- `find-window` matches against masked text only (screens, window names, pane titles) and its
  results are masked snippets, checked again by the leak interlock.
- A profile runs only on a defined host; an undefined host stops the hub at start and is refused at
  pane start, never run on the PC. Workspace `hostCwds` folders are checked like `macCwd` (no `..`).
- `display-popup` starts `config.json` profiles only and never runs a command; `pipe-pane` writes
  only bare file names under `run/pipes/` and never pipes into a program.
- `save-layout` writes structure only to `run/session-state.json` (git-ignored): window names, split
  trees, profile and host ids, window options. No pane text, scrollback, history, buffers, folders or
  connection details; a tampered or oversized file is refused whole, and restore starts `config.json`
  profiles only. `find-window` matches masked text only, so a search cannot confirm a secret.
