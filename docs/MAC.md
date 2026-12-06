# The Mac side

The hub runs on the PC. The Mac takes part in two ways:

- **`[MAC]` panes**: the hub starts `ssh -tt mac ...` on the PC, so a Mac shell lives in a pane like any
  other. Keys only (`BatchMode=yes`), known hosts only (`StrictHostKeyChecking=yes`), nothing forwarded
  to the Mac (`ForwardAgent=no`, `ClearAllForwardings=yes`), keepalives every 15 s. When the link
  drops (ssh exit 255) the pane shows a blinking ring and reconnects in place, keeping its scrollback.
- **A browser on the Mac** attaching to the same session, through one of two transports:

| Transport | Config | Mac browser opens | Needs |
| --- | --- | --- | --- |
| Reverse tunnel (default) | `"transport": "loopback"`, `"mac": { "tunnel": true }` | `http://127.0.0.1:7777/?t=<token>` | Remote Login on the Mac |
| Tailscale | `"transport": "tailscale"` (optional `"tailscaleAddress": "100.x.y.z"`) | the `from the Mac over Tailscale:` URL the hub prints | Tailscale on both machines |

In both cases the hub listens on `127.0.0.1` and, in tailscale mode, on the PC's own Tailscale address
(100.64.0.0/10). Never `0.0.0.0`, never a LAN address; `Host` and `Origin` must match those addresses
and the port exactly, and the token is still required.

`config.json` holds no names or addresses: `mac.target` is an alias from the PC's `~/.ssh/config`.

Since stage 12 the Mac can also be written as a `hosts[]` entry with `"id": "mac"` (same `target`,
`tunnel`, optional `port`, `identityFile`, `targetsDir`); the `mac` block keeps working unchanged.
When both are given the `hosts[]` entry wins. See the Hosts section of the [README](../README.md#hosts).

Other ssh hosts (`[VM]`, `[VPS]`, ...) work like the Mac for panes: the same key-only ssh options,
in-place reconnect, `persist: "tmux"` (session `qmux-<host id>-<pane id>` there; the Mac keeps
`qmux-<pane id>`), per-workspace folders through `hostCwds`, and the same secret rule for anything
qmux writes into their panes. The setup steps below (an alias in `~/.ssh/config`, a key, the host in
`known_hosts`, password login off, optional tmux) apply to each of them; the reverse tunnel and the
shortlist hand-off stay Mac-only.

## First setup

Do the steps in this order: key login must work before password login is switched off.

**Mac**

1. System Settings > General > Sharing > Remote Login: on, "Allow access for: Only these users" = you.

**PC** (PowerShell)

2. A separate key for qmux:
   ```
   ssh-keygen -t ed25519 -f $env:USERPROFILE\.ssh\qmux_mac -C qmux-pc
   ```
   qmux cannot answer a passphrase prompt (`BatchMode=yes`). Either leave the passphrase empty, or set
   one and load it into the Windows `ssh-agent` service once per boot (`ssh-add $env:USERPROFILE\.ssh\qmux_mac`).
3. The alias, in `$env:USERPROFILE\.ssh\config`:
   ```
   Host mac
     HostName <the Mac's name or address>
     User <your Mac user>
     IdentityFile ~/.ssh/qmux_mac
     IdentitiesOnly yes
   ```
4. Copy the public key (this one time with the Mac password):
   ```
   type $env:USERPROFILE\.ssh\qmux_mac.pub | ssh mac "umask 077; mkdir -p ~/.ssh; cat >> ~/.ssh/authorized_keys"
   ```
   The first connection asks to trust the Mac's host key. Compare the fingerprint with the one the Mac
   shows for `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`, then answer `yes`. qmux never adds host
   keys itself (`StrictHostKeyChecking=yes`), so this step is required.
5. Check that the key alone works:
   ```
   ssh -o BatchMode=yes mac echo ok
   ```

**Mac** (Terminal)

6. Switch off password login for ssh:
   ```
   printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin no\n' | sudo tee /etc/ssh/sshd_config.d/100-qmux.conf
   sudo launchctl kickstart -k system/com.openssh.sshd
   sudo sshd -T | grep -E 'passwordauthentication|kbdinteractive'
   ```
   Both lines must say `no`. Leave `GatewayPorts` at its default (`no`): the tunnel must stay
   loopback to loopback.
7. Optional, for persistent panes: `brew install tmux`.

**PC**

8. In `config.json` pick the transport (`mac.tunnel: true`, or `transport: "tailscale"`), start the hub,
   and open a `zsh` or `zsh (tmux)` window.
9. Check that nothing listens on a wildcard:
   ```
   netstat -ano | findstr :7777
   ```
   Only `127.0.0.1:7777` (and, in tailscale mode, `100.x.y.z:7777`) may be `LISTENING`; never
   `0.0.0.0:7777` or `[::]:7777`. With the tunnel, on the Mac: `lsof -nP -iTCP:7777 -sTCP:LISTEN` shows
   `127.0.0.1:7777` only.

To keep the Mac browser's URL valid across hub restarts, set a fixed token on the PC before starting:
`$env:QMUX_TOKEN = '<at least 32 of A-Z a-z 0-9 _ ->'`.

## Persistent panes (tmux)

A profile with `"persist": "tmux"` (the shipped `zsh-tmux`) runs inside the tmux session `qmux-<pane id>`
on the Mac. A long recon job keeps running when Wi-Fi drops; the reconnecting ssh attaches to the
same session (`tmux new-session -A`). Without tmux on the Mac the pane runs the plain shell instead.

| Event | tmux session |
| --- | --- |
| Link drops, pane reconnects | kept, re-attached |
| `prefix x` / kill, or closing the pane | ended (`tmux kill-session -t =qmux-<id>` over a one-off ssh) |
| Hub stops or restarts | kept running |
| Mac unreachable at kill or close time | kept: end it by hand |

Pane ids start at 1 again after a hub restart, so a new pane N attaches to a `qmux-N` left over from
before. List and end leftovers from the PC:
```
ssh mac tmux ls
ssh mac tmux kill-session -t qmux-3
```
Inside tmux, history is tmux's own: press the qmux prefix twice (`Ctrl+B Ctrl+B`) to send tmux its
prefix, then `[` for tmux copy mode.

## Bugbounty targets on the Mac (`macTargetsDir`)

When a target is active, a new `[MAC]` pane in a `bugbounty` workspace opens in
`<macTargetsDir>/<target>` instead of the workspace's `macCwd`. The folder is created on first use
(`mkdir -p`) and the shell gets `QMUX_TARGET` and `QMUX_MAX_RPS`, the same as a PC pane.

- `macTargetsDir` in `config.json` defaults to `~/bugbounty-recon`. It must be `~/...` or an absolute
  path made of letters, digits, `.`, `_` and `-` only; anything else stops the hub at start.
- It is a recon working folder, not a copy of the PC's target folder. Nothing is synced:
  `scope.txt` and `rules.md` stay on the PC and are checked there (the Scope tab, cyber-base).
- `headers.json`, `tokens.json` and `.env` never go to the Mac: qmux does not read them, does not send
  them over ssh and does not put them in the pane environment. Keep session headers and API tokens
  on the PC only.
- Panes in `general` workspaces (such as `home`) never get a target folder or the target variables.

## After a Mac reset (about 2 minutes)

A reset gives the Mac a new host key and an empty `~/.ssh`. On the PC the old key pair and alias stay.

1. Mac: Remote Login on, only your user (setup step 1).
2. PC: forget the old host key, then copy the key again and trust the new host key after checking its
   fingerprint (setup step 4):
   ```
   ssh-keygen -R <the Mac's name or address>
   type $env:USERPROFILE\.ssh\qmux_mac.pub | ssh mac "umask 077; mkdir -p ~/.ssh; cat >> ~/.ssh/authorized_keys"
   ```
3. PC: `ssh -o BatchMode=yes mac echo ok` prints `ok`.
4. Mac: password login off again (setup step 6); `brew install tmux` if you use `zsh-tmux`.
5. Tailscale mode only: install Tailscale on the Mac and sign in to the same tailnet.
6. PC: restart the hub, open a `[MAC]` pane, run `netstat -ano | findstr :7777` (setup step 9).

## More remote hosts (`[VM]`, `[VPS]`, stage 12)

Every other ssh host is set up like the Mac: an alias in the PC's `~/.ssh/config`, a key, the host in
`known_hosts`, password login off and, if panes should survive a lost link, tmux installed there.
Then add it to `hosts[]` and give it profiles (placeholders only, never real names or addresses):

```json
"hosts": [
  { "id": "vm", "label": "VM", "color": "teal", "target": "vm-box" },
  { "id": "vps", "label": "VPS", "color": "rose", "target": "user@vps.example", "port": 2222 }
],
"profiles": {
  "vm-sh": { "host": "vm", "label": "vm bash", "remote": "bash -l" },
  "vps-tmux": { "host": "vps", "label": "vps (tmux)", "remote": "bash -l", "persist": "tmux" }
}
```

- Colours come from a fixed palette (amber, teal, blue, violet, rose, emerald); `pc` is reserved.
- `persist: "tmux"` keeps the shell in tmux session `qmux-<host id>-<pane id>` on that host, so a
  reconnect re-attaches to it. Without it a reconnect starts a fresh shell.
- A lost link shows `[qmux] link to [VPS] lost ...` in the pane; qmux tries again with a growing pause
  and gives up after 12 failed tries (the pane stays, close it or open a new one).
- Per-workspace folders: `"hostCwds": { "vps": "~/work" }` in a workspace (same rules as `macCwd`).
- Anything qmux writes into these panes (send-to-pane, `send-keys`, `paste-buffer`, synchronized
  windows) gets the same secret check as `[MAC]` panes. The reverse tunnel and the shortlist hand-off
  stay Mac-only.

## Troubleshooting

| Symptom in the pane | Meaning |
| --- | --- |
| `Host key verification failed` | Host key changed (Mac reset): `ssh-keygen -R ...`, reconnect by hand, check the fingerprint |
| `Permission denied (publickey)` | Key missing from `~/.ssh/authorized_keys` on the Mac, or wrong `IdentityFile` |
| `Could not resolve hostname mac` | No `Host mac` alias in the PC's `~/.ssh/config` |
| `giving up after 12 failed connections` | 12 tries in a row that did not stay up for 10 s; fix ssh, then open a new pane |
| Status bar `tunnel down` | Hover it for the last ssh error; the tunnel retries on its own (1 s up to 30 s) |
