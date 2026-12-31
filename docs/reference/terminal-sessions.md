# Choose a Herdr session for a terminal view

Use `--session <name>` to open a view in a named Herdr session on the daemon's
host. For example, keep development and production rigs in separate sessions:

```sh
rig terminal open future-rig --provider herdr --session default --json
rig terminal open future-prod-rig --provider herdr --session future-prod --json
rig terminal status --provider herdr --session future-prod --json
```

The explicit provider form places the view in the existing Herdr session
without opening a desktop window. Use Herdr's own session management to prepare
the session. An unavailable selected session returns `herdr_unavailable`; it
does not redirect the view to a different session.

The `session` field in an open result confirms the requested selection. Status
also names the session and returns its resolved control socket in `status.launch`.
Session names are a single non-empty name, such as `future-prod`, rather than a
socket path. `--session default` explicitly selects Herdr's default session.

## Default selection and scope

When Herdr is selected with no `--session`, the daemon uses the endpoint selected when it started:
its `HERDR_SOCKET_PATH`, then its `HERDR_SESSION`, then the default endpoint.
Setting either variable only on a later `rig terminal open` command does not
change that daemon configuration. Pass `--session` for a per-command selection.

With neither a provider nor a session, the daemon's open and preview APIs try
a live Herdr first, then a live cmux. An explicit session always selects Herdr
and skips that fallback, including when the daemon's default Herdr endpoint is down.

Session paths use the daemon's `XDG_CONFIG_HOME` when set, or `HOME/.config`
when unset. Relative paths (including an empty value) resolve from the daemon's
startup directory, matching Herdr's configuration selection. Named sessions live under
`herdr/sessions/<name>/herdr.sock`; `default` uses `herdr/herdr.sock` directly.
These settings are captured when the daemon starts.

If the requested name equals the daemon's `HERDR_SESSION`, it keeps that
session's explicit `HERDR_SOCKET_PATH`. A different requested name uses the
configuration-tree path, without reusing the override or inferring a session
from an arbitrary socket path. With an explicit socket but no configured
session name, omit `--session` to keep that exact endpoint. A missing selected
socket never falls back to another session. Viewer and follow operations carry
that exact socket to the CLI through `HERDR_SOCKET_PATH`, without an explicit
CLI `--session` that would override it. They check that the CLI reports the
selected socket before changing its panes. Daemon-side CLI calls retain the
startup environment; desktop follow uses the socket confirmed by the daemon.

The selection belongs to the request. Saved views still describe membership
and layout, so pass `--session` again when reopening the view in that session.

The existing view rules apply: saved views, rig and pod views, read-only mission
and slice views, pagination, absent seats and partial results all use the same
composer. Selecting a session changes where those tiles are placed. It does
not relaunch the seats' tmux sessions or move queue ownership.

## Open results

For Herdr, a successful layout request alone does not count its seats as opened.
OpenRig checks the returned tab's pane list. A missing tab identity or an
unreadable, empty or unattributable listing puts the affected seats in
`degraded`, with `code: "pane_unconfirmed"`, instead of `opened`. The CLI and
TUI name those seats as unconfirmed. Inspect the terminal before retrying:
the layout may have taken effect even though its panes could not be confirmed.
Confirmed seats on other pages still count; with none confirmed, the command
returns a nonzero exit status. Reusing an existing workspace keeps its separate
reuse result. This pane check does not prove desktop visibility or create a
verified viewer mapping.

## Replacing a seat's session

New tiles keep their place when a seat's tmux session is replaced. They wait up
to 30 seconds for the same session name and managed seat identity to return,
then show the new session with the original read-only setting. This uses the
shared tile command for Herdr, cmux, Rex and plain tmux, including SSH tiles.
In-place handover and restart keep showing the same session. The exception is
an SSH tile when the local tmux server is isolated: it runs
`rig terminal attach` on the seat's host (`--read-only` for a read-only tile),
which attaches with tmux once (`tmux attach -r` for a read-only tile). It
doesn't follow a replaced session or a restarted tmux server; reopen the view.

Writable tiles attach immediately, as in 0.7.10. Their visible terminal sizes
the agent's PTY under tmux's normal client sizing policy, and resizing the
terminal reflows new output. A Herdr view's local writable tiles
(`--provider herdr`, `rig terminal open --all`, and Herdr's following views and
viewers) attach the same way: tmux sizes the agent to the tile that gains
keyboard focus or is typed in (Herdr passes focus in and out to the tile), as
for any client. Focus reaches tmux only with its server-wide option
`focus-events` on (`set -g focus-events on` in `~/.tmux.conf`, then reattach).
OpenRig doesn't change it: it's the person's own setting for every session on
their server. With it off, typing alone moves the size. Read-only tiles remain observers: they neither
resize nor type into another seat. An ordinary tmux detach ends the writable
tile without stopping the agent. A replacement with a different managed seat
identity is not followed. If no replacement returns in time, or a
session has no managed identity, reopen the rig view with
`rig terminal open rig:<name> --window` (or your explicit provider).

As in published 0.7.10, Enter or Ctrl-C typed while a new writable tile is still
attaching can close that viewer. The agent keeps running; reopen the view.
Once attached, keys and paste use native tmux input handling.

## Sizing and older views

Use tmux's inherited `window-size latest` policy for the terminal most recently
used to control sizing. OpenRig does not change a person's global tmux policy.
A deliberate `window-size manual` setting remains an explicit fixed-size choice.
`rig capture --readable` reads such a window as it is and names the command that
drops the window's own setting (`tmux set-window-option -t <window> -u window-size`
with the daemon's server flags, to run on the daemon's host), for when you want it
to follow its inherited sizing again.
Herdr tiles pinned their seat from 0.7.23 through 0.8.4: the window `manual`, with the seat's size recorded in its
`@openrig-pin-width` and `@openrig-pin-height` options and hooks on the seat's session. That pin stayed after every viewer left, so
the window kept its size whatever attached next. OpenRig clears it now: when Studio opens the seat's terminal, when a fit begins, and
each time a Herdr view opens it, before its tiles open and again after (an old tile Herdr replays on a restart runs its pinned command
until its view is opened again and the tile replaced). A pin record whose holders have all stopped doesn't count as holding it. The window gets its own sizing back and the record goes. The old
tile's hooks may stay on the session, but they act only while the record is there. A tile still running the pinned command is
replaced when its view next opens. A window someone else made `manual` (no `@openrig-pin-width`), or one an OpenRig pin holds, is
left alone.
OpenRig's temporary layout and readable-capture pins release by unsetting the
window's local `window-size` option; they do not restore an old local override.
With the last pin released, the window inherits the global policy again.

Browser terminals do not pin the agent's PTY by default. For an explicit fixed
90-by-27 browser terminal, use `rig config set terminal.fixed_geometry true`.
Set it to `false` to return to the default. This applies to newly created browser
brokers after existing browser subscribers disconnect; it does not configure
native Herdr tiles. A temporary readable capture uses
`rig capture <seat> --readable` or `--size <columns>x<rows>` and releases its pin
when the capture finishes. It does not unset a manually fixed window it did not
pin.

A browser terminal that connects with `?geometry=1` learns the pane's columns
and rows, and the pinned 90 by 27 when `terminal.fixed_geometry` is on; see
[Writing a daemon client](daemon-http-clients.md#route-details).

### Fit to my phone: the one viewer resize

No viewer resizes the agent's pane, with one exception that a person chooses: **Fit to my phone** (Studio's button says "Fit to this
screen" on a computer). The person typing chooses it: Studio sends a fit when its person starts typing in Type, at that screen's size, so
whoever is typing sets the width, and the button asks for it before typing. A browser viewer in Type mode can send
`{"type":"fit","cols":N,"rows":M,"label":"<who>"}` on its terminal socket, and the daemon pins the window to that size through the same
pin record as the fixed geometry and readable captures, so an agent such as Claude Code or Codex redraws at a phone's width. (A phone can't
get readable text any other way, because those agents hard-wrap at the pane's width themselves; joining wrapped lines gives the same
lines back.)

- **One holder at a time:** the viewer that asked last. The daemon takes a fit over only on a fit request: not a viewer connecting,
  not input, not output, and not a renewal. Studio sends that request when its person types (at most once a second while it doesn't
  hold the fit), so typing on another screen moves the width there; while its holder's box changes size (a phone turned, a window
  resized), it sends the new size. Watching never sends one.
- **Leased:** the holder sends `{"type":"fit-renew"}` every few seconds while it types. A missed renewal gives the size back (a
  phone's suspended page sends nothing and never closes cleanly), and so do `{"type":"fit-release"}` (the holder leaving Type or
  closing: it releases only the sender's own fit, so a page whose lease lapsed can never undo a fit another viewer took since),
  `{"type":"fit-give-back"}` (any viewer choosing "Give the size back", a person's explicit act, which releases whoever holds it),
  the holder disconnecting, and ten minutes without input from it. The lease is 12 seconds against a
  3-second renewal, so a lossy network can drop a few renewals without the width changing. A page whose lease lapsed doesn't ask again
  by itself; Studio asks again when its person types again. A terminal that isn't a Studio page (a desktop Herdr tile, a person's own
  `tmux attach`) takes the size when it gains focus or its person types in it after the fit began: the fit is given back, the window is
  sized to that terminal, and other viewers hear the holder as "a terminal on this computer". With tmux's `focus-events on` it must be
  focused at the time, so a terminal that only loses focus (a screen locking, another app clicked) never takes it; with it off, typing
  alone counts. A terminal that attaches after the fit began (a tile restarting) takes it only once someone types in it.
- **Shown:** viewers that connected with `?geometry=1` get a binary frame `{"type":"fit","holder":"<label>"|null,"you":bool}` on every
  change and when they join, nobody holding included (a page that reconnected after its fit was given back hears it). A refused fit
  comes back to the asker as the same frame with `"why":"fit_unavailable"` or `"why":"fit_bad_size"`. Every other viewer can say who holds the size.
- **Given back safely:** each fit has a generation, so a stale holder's lease, renewal or release never undoes a newer one. The
  give-back goes through the pin record, so a newer pin keeps the window. With `terminal.fixed_geometry` on, the window returns to its
  90 by 27. A window fixed by a person (a `manual` window with no OpenRig pin record) isn't fitted: the request answers
  `fit_unavailable`. A window an earlier Herdr tile pinned is cleared first, then fitted.
- **No in-between sizes:** a fit resizes the window before fixing it, so the agent never sees tmux's default 80 by 24 on the way. The
  give-back lets tmux size the window first; only when nothing resized it (no client sizes it, or `window-size manual` is set globally)
  does the size from before the fit go back. Each size the agent is given costs it a redraw.
- **Size range:** 20 to 300 columns and 5 to 200 rows (`fit_bad_size` otherwise).
- **The size given back** is the pane's size from when the fit began. It's also written beside the pin record
  (`@openrig-fit-before`), so after a daemon crash mid-fit the next fit on that window gives back the real size, not the phone's. A fit
  that moves to another window (the session's current window changed) gives the first window back first.

**Who sizes: `terminal.sizing`.** Whenever no Studio fit holds the window, tmux's own `window-size latest` rule sizes it to the client
that gains focus or is typed in, Herdr tiles included, under either setting. `lease`, the default: a Studio fit is the one lease, and a
terminal on this computer takes it back by focus or typing, as above. `latest`: a terminal on this computer doesn't take a held fit
back; it gets the size once the fit is given back. It's there to compare the two on one machine: `rig config set terminal.sizing latest`.

A `{"type":"text","text":"…","submit":true}` frame writes the words and then presses Enter in the same guarded write, never Enter
alone when the words didn't land. Studio's terminal composer sends its words this way. While a menu waits on the screen (a question's
choices, a permission, a hook's trust gate), neither the words nor Enter go, since Enter would pick the highlighted option: the daemon
reads the screen itself, so this holds in the seconds before the agent's state says a menu is up. Text already in the input box holds them
back too (`draft_waiting`), except Claude's faint prompt suggestion and a picture the composer put there; and after the words are
written, Enter goes only when the box shows exactly them (`words_changed` otherwise, with the words left there). A viewer that connected with
`?geometry=1` hears it as a binary frame `{"type":"input","sent":false,"why":"choice_waiting"}` (or `draft_waiting`, `words_changed`); another hears it as a line of terminal
text. Keys always go, since they're how a person answers the menu.

**Scrolling back and Find, for one viewer.** `{"type":"scroll","offset":N}` shows this viewer the pane's history `N` lines above the live
bottom (`0`: live again), read with `capture-pane` so no other viewer's view moves and the pane never enters copy mode. A viewer that
connected with `?geometry=1` hears where it landed: `{"type":"scroll","offset":N,"top":bool}`, `top` meaning the start of the history.
`{"type":"find","text":"…","index":K}` finds the words (case-insensitive, colour ignored) in the last 10,000 history lines and the
screen, newest first, and scrolls this viewer to the `K`th matching line, wrapping either way. It answers
`{"type":"found","total":T,"index":K,"offset":N,"row":R,"searched":S}`: how many lines matched, which one this is, where the view now
sits, the match's row in it (`-1` for none), and how many lines were read (`0` when the pane couldn't be read). A match on the live
screen takes the viewer back to live. Both work when typing is off, since neither writes to the pane.

Kept writable 0.7.8/0.7.9 viewers can retain an old `ignore-size` attach, kept
writable 0.7.10 viewers (every writable Herdr viewer from before the pin) size
their seat instead of pinning it, and pre-reflow 0.7.11 viewers can retain the
old mirrored display. Changing saved argv cannot change that running client, so
a following canvas or ensure-viewer that finds one keeps it and asks for this
step. Close only the owned Herdr viewer pane
and open a fresh view with `rig terminal open <view> --provider herdr`; the
agent's tmux session and conversation keep running. For a retained `--follow`
canvas, first select `--no-follow`, then close its owned viewer panes and open
a fresh ordinary view. Continuing that old following canvas is not an automatic
live-client migration. Read-only viewers do not need this step.

## Desktop windows and previews

```sh
rig terminal open future-prod-rig --session future-prod --window --json
```

The window launcher, readiness checks, workspace inventory, reuse and layout
application use the selected endpoint. When launched inside Herdr, the current
Herdr endpoint must match that selection to reuse the current terminal. To
place a view in another existing session from such a caller, use the explicit
`--provider herdr` form without `--window`.

An endpoint-mismatch error also gives a command for the caller's own session,
such as `rig terminal open future-rig --session work`. Previously it only
explained how to place the view in the daemon's selected session. The caller's
name comes from the same resolved socket path used by the endpoint check:
`~/.config/herdr/sessions/<name>/herdr.sock`, or `default` for
`~/.config/herdr/herdr.sock`. An explicit `HERDR_SOCKET_PATH` takes precedence
over `HERDR_SESSION` for both the check and the suggestion. Other custom socket
paths keep the existing guidance without guessing a session name, even when
`HERDR_SESSION` is set. Reporting the mismatch opens nothing.

Previews include the selected session in their fingerprint. A preview from one
session cannot authorize an open in another; refresh the preview after changing
the selection. The CLI asks the daemon to confirm named-session support before
requesting an open, so an older daemon cannot silently ignore the option and
write into its default session. An unconfirmed reply after an open is reported
as an unknown outcome; inspect the selected session before retrying.

`--session` applies to Herdr. A named session does not fall back to plain tmux
when Herdr is absent, and combining a session with cmux is rejected. Existing
workspaces are kept during reuse checks. Any suggested cleanup command for a
stale named-session workspace includes the selected socket.

## Rex

```sh
rig terminal open future-rig --provider rex --json
rig terminal open future-rig --window --json
rig terminal status --provider rex --json
```

`--provider rex` opens the view as a new session on the daemon's Rex server,
one window per page of the view, without switching any app to it. A tile whose
attach fails within ten seconds stays open showing the error, and the result
lists that seat as degraded when the failure shows up in the check made about
two seconds after opening. OpenRig picks
Rex only when it is named, or for `--window` (or no provider) when the command
runs inside a Rex block, including in a tmux started there. Everywhere else the
defaults above are unchanged, and the daemon's open and preview APIs never pick
Rex for a request that names no provider.

From inside Rex, the window form first checks that the daemon uses the same Rex
server as the calling terminal. When they differ, nothing is opened. After the
open it asks the Rex app showing the caller's session to switch to the new one,
choosing the app whose window holds the caller's terminal when several show it.
When no app can be chosen, or the app refuses the switch, the result names the
session to select by hand. A Rex app accepts the switch only with Remote Control
turned on in its Settings, under Rex Server.

Each local seat's tile shows the seat's runtime (such as Claude Code or Codex) and
its activity: working, idle, or blocked (with a permission kind for a permission
prompt). The tile gets the current activity once it opens and each change after
that, as `rig ps --nodes` resolves it. A Rex tile attached to the seat some other way, by
hand or by Rex after an app restart, is caught up within about ten seconds, or within
five minutes when no Rex tile was showing the seat before.
Rarely, a report can arrive in the middle of tmux's own output and garble part of a
Rex tile until it redraws. When OpenRig doesn't know a seat's activity,
the tile shows none rather than idle. OpenRig writes its status as its own record
(`id=openrig`), so a status the agent reports itself, with its message and any other
records, stays alongside it, and OpenRig's clear removes only its own record.
OpenRig writes these reports only to the
tmux clients attached to the seat that identify themselves as Rex, so other
terminals attached to the seat get nothing and no tmux option changes.

The daemon finds `rex` in `$REX_BIN_DIR`, then on `PATH`, then inside the Rex
app on macOS, and uses its own `REX_SERVER` when set. It never starts a Rex
server. An open view is not reused: opening it again adds a numbered session,
such as `future-rig (2)`. `--session` applies to Herdr only. An unreachable Rex
server returns `rex_unavailable` and a failed session create returns
`rex_session_failed`, both as HTTP 200 results with `ok: false`. When Rex
doesn't confirm a session create or a page, for example because its reply
timed out, OpenRig closes nothing: the result says `rex_outcome_unknown`, or
adds a note when other pages opened, and names the session to check in Rex
before retrying. `rig terminal status` gives Rex about a second to answer.

## herdr-app

`--provider herdr-app` opens the view in the herdr-app window you run it in. Inside a herdr-app terminal, plain `rig terminal open <view>` does the same when that window is answering (finding the socket file is how OpenRig guesses you are in a herdr-app window, and whether the window is reachable is checked by asking it). `--window` always asks for a new desktop window. See [OpenRig views in herdr-app](herdr-app.md).

## Orca (experimental)

```sh
# From within an Orca terminal, use that terminal's workspace:
rig terminal open saved:kernel --provider orca

# From another shell on the same machine, select an existing workspace explicitly:
rig terminal open future-rig --provider orca --orca-workspace 'path:/path/to/worktree' --json
```

This experimental provider supports macOS and Linux. WSL2 is untested, and
native Windows is not supported. It was tested on macOS with **Orca 1.4.263**, and on one Linux setup
(Pop!_OS 24.04, the Orca 1.4.304 AppImage).
Run it on the same machine and under the same account as the running OpenRig daemon
and Orca desktop. Register the [Orca CLI](https://orca.dev/docs/cli/reference)
in Orca's settings if needed. If its command is not on `PATH`, as with a Linux
AppImage, set `ORCA_CLI_COMMAND` to it. Use `orca worktree ps --json` to find workspace
selectors. The OpenRig for Orca plugin and Herdr are not required.

Run `rig tui` directly in an Orca terminal on macOS or Linux and choose **Open terminals**
to open the view in that Orca workspace. **Topology** prepares a fresh plan on
click; **Terminals** lets you preview the plan before opening. OpenRig asks Orca
to show the first new tab only if the plan still matches and the calling terminal
and all planned local panes are reconfirmed in the same local runtime and workspace.
The preview marks remote seats as unsupported; refresh it if the plan has
changed. For a remote daemon, the TUI shows manual attach instructions instead
of offering to open Orca panes. It never launches a different terminal app as a
fallback. A shared dashboard or a TUI running in tmux does not infer the Orca
workspace of the person viewing it.

With `--provider orca`, the CLI defaults to the calling Orca terminal's
workspace, even if its shell has changed directories. Pass `--orca-workspace`
to choose another existing local workspace, or to run the command from outside
Orca. Plain `rig terminal open` does not auto-select Orca.

It never creates a worktree or launches an agent. It opens one Orca tab per
view page and splits it into panes for the existing local seats, preserving
read-only views. Orca placement runs on the CLI side and does not change setup
or the daemon API. Remote seats and remote Orca workspaces are not supported.

To close a split Orca tab all at once, click the **×** on the tab itself.
With a terminal pane focused, Orca's close-pane shortcut (**⌘W** by default on macOS) closes that pane instead.
Closing the Orca tab disconnects the viewers without stopping the OpenRig seats.

The CLI opens without requesting focus by default; Orca may still activate a
tab when splitting a multi-seat page. An unsupported, skipped, or unconfirmed
TUI switch leaves tabs in place without retrying. The TUI reports the workspace
and tabs with confirmed panes, pane connection, first-tab switch, and agent
attachment separately. A connected Orca pane does not prove a working tmux
view or live agent attachment. If the CLI, required commands, or workspace
cannot be confirmed during preflight, no tab is opened. If a create, split, or
pane connection cannot be confirmed, the TUI stops creating tabs and panes,
leaves anything already opened in place, and reports what it confirmed. Inspect
Orca before retrying. The CLI never retries a create or split automatically.
`--window`, `--all`, `--follow`, named sessions, and provider-specific
`terminal status` or `close` are not supported for Orca yet.

### Orca CLI compatibility

The public CLI reference documents the worktree and terminal commands. The
following details come from Orca **1.4.263**'s CLI help, bundled guide
(`orca skills get orca-cli`), and runtime JSON replies. Recheck them when
updating this integration:

- **Local runtime:** The tested commands use `--environment local` to override
  paired-runtime settings. The public reference shows `--host local` for host
  selection, but Orca 1.4.263 rejects it on `status` and `worktree show`, and
  `terminal create`, `split`, and `show` advertise `--environment`, not
  `--host`. If the required local selector is unavailable or rejected,
  OpenRig reports a CLI compatibility problem and does not try an unpinned
  runtime.
- **Workspace identity:** For the default lookup, OpenRig uses
  `ORCA_WORKSPACE_ID` (or `ORCA_WORKTREE_ID` if unset) and passes the exact
  `folder:<id>` or `id:<worktree-id>` selector to `worktree show`. Orca's
  `current` and `active` selectors follow the shell's current directory, so
  OpenRig does not use them for this default. `worktree show` supplies `id`,
  `hostId`, and, for Git worktrees when available, `identity.key` and
  `identity.executionHostId`. Tab creation uses the resolved `folder:`,
  `identity:`, or `id:` selector.
- **Reply metadata:** `_meta.runtimeId` keeps all calls on the same Orca
  runtime. `status` supplies `app.running`, `app.desktopWindowStatus` and
  `runtime.reachable`. The terminal replies supply `handle`, `tabId` and
  `worktreeId`, plus `executionHostId` and `hostPlatform` where available;
  `terminal show` supplies `connected` and `orphaned` for pane confirmation.
  The optional `terminal switch` uses `--environment local` too; OpenRig
  reports navigation as confirmed only if its `focus` reply names the expected
  terminal, tab and workspace and sets `navigated: true`.

## HTTP API

- `POST /api/terminal/open`: `{ view, provider?: "herdr", session?: string, expectedPlan?: string }`.
- `POST /api/terminal/open-all` (bearer auth): `{ provider?: "herdr", session?: string, viewportColumns?: number, reuseLive?: boolean }`. `reuseLive` defaults to true: a rig whose view is still open with live tiles is focused, not opened again; `false` opens a copy.
- `POST /api/terminal/close-all` (bearer auth): `{ provider?: "herdr" | "tmux", session?: string }`. Maps a corrupt ownership ledger (`corrupt_ledger`) to HTTP 500 without overwriting ledger files.
- `GET /api/terminal/preview?view=<view>&provider=herdr&session=<name>` (optional `&bulk=1` for `rig:<id>` bulk partitioning).
- `GET /api/terminal/status?provider=herdr&session=<name>`.
- The alias `POST /api/rigs/:rigId/terminal/open` accepts the same session and
  preview binding, with the rig determining the view.

Malformed names and unsupported provider/session combinations return HTTP 400
before socket calls. A changed preview returns HTTP 409. An unavailable Herdr
session keeps the normal HTTP 200 provider result with `ok: false`, its selected
`session`, an error code and direct-attach guidance.
The `kernel_seats_unavailable` result also keeps the selected session, so the CLI
reports that known failure instead of replacing it with an unconfirmed-session error.

## Bulk rig viewers (--all)

`rig terminal open --all` opens one viewer per non-empty local rig in sorted
rig-name order (`rig:kernel` once as a rig view; never `openrig kernel` or
`saved:kernel`). Supported providers are `herdr` (which uses `reuseLive` on `--all`
to reuse an intact live workspace without rewriting an existing ownership record),
desktop `--window` with Herdr installed (opening one Herdr window once Herdr is
preflighted, then applying per-rig workspaces), or `--provider tmux --window`
(opening one tagged `openrig-view-<id>` tmux session per non-empty rig with an
`@openrig_rig_viewer` nonce). `herdr-app`, `cmux`, `rex`, and `orca` return
`unsupported_provider`; plain `tmux` without `--window` returns
`tmux_requires_window`. Seats on remote hosts (`host != null`) are reported under
`skipped` when `TerminalService` receives hosted rows (the current single-host
daemon inventory projection in `toLiveSeatRow` does not populate `host`), and
stopped/unbound/external seats become `absent`.

On native Windows, `--all` without `--provider herdr` (including `--provider tmux --window`)
requests one Windows Terminal window per non-empty rig instead of a tmux viewer session. Each window
has a tab per page and a pane per local seat, attached in place with psmux as `rig terminal open
<view> --window` does. No viewer session or ownership record is created, so `rig terminal close --all`
does not close these windows; close them in Windows Terminal.

Repeated bulk opens through the tmux fallback create another viewer session per
non-empty rig. That path does not confirm or reuse an earlier viewer's current plan.

A bulk Herdr open waits up to 240 seconds for the daemon. With no answer by then, its result is
unconfirmed: with `--json`, `--provider herdr` reports `bulk_open_outcome_unknown`, and an open through
`--window`, or one naming no provider, reports `terminal_window_failed` with the same message. The
daemon may still be opening views. Look at
the existing Herdr views before retrying, because a retry reuses only a view confirmed live, so a rig
still opening can get another workspace.

Bulk open uses each rig's ID. Names are display text. The views response keeps
its existing name list and adds `rigIdentities` for clients that need stable IDs.
The bulk tmux window client requires that identity list. Individual named views
remain supported; an exact ID takes precedence in lookup.

Herdr rig workspaces show the human rig name. Their tab plan markers and live
reuse keys use the canonical rig ID. Name and ID aliases for the same current
rig resolve to that identity before composition. Two rigs with the same name
retain separate reuse identities, even when their attachments match. Kernel and
saved named views keep their existing label and reuse rules. Legacy workspaces
with name-based tab markers are not renamed or closed. They may not match a new
ID-based reuse request.

For Herdr, a new rig viewer with complete workspace, tab, tab-label and pane
identity has an ownership entry per endpoint under `private/terminal-rig-viewers`.
Reused or incomplete Herdr workspaces get no new entry. Both single and bulk rig
opens report incomplete ownership or a failed record write.
During close, a viewer's failed journal removal returns a failed viewer result.
Earlier results remain and later viewers and endpoints continue. An endpoint
failure after iteration preserves gathered results and reports unresolved
viewers. A failed removal does not establish that the journal entry is gone.
Corrupt-ledger preflight still refuses before viewer iteration.

For tmux, the proof lives in session options. `@openrig_rig_viewer_proof` contains
the original session ID/name, window/pane IDs, view, endpoint and nonce in a
versioned base64url JSON value. `@openrig_rig_viewer` publishes the nonce last.
Close requires both values. A failed option write leaves the viewer open with
an ownership warning. It does not grant close authority from a partial proof.
There is no separate tmux ledger or registration/retirement HTTP route. Old tmux
ledger entries remain on disk but grant no close authority. Old or unqualified
viewers need manual inspection. No external closing-phase record is needed:
the proof disappears with the session, and a failed close can inspect the same
remaining session options again.

Saved (including `saved:rig:...`), pod, seat and task viewers get no tmux ownership
options. Pre-existing viewers without complete options are left untouched.
If a bulk CLI `tmux
--window` launch fails after creating a rig viewer, OpenRig verifies matching
nonce, window/pane inventory, and zero attached clients before killing the
session (`cleanup: "closed"`, or `"already_gone"` if the viewer
session had already disappeared); modified, attached, permission-denied, or
unconfirmed viewers are retained with their session options preserved and reported as
`cleanup: "unknown"`.

`rig terminal close --all [--provider herdr|tmux] [--session <name>]` reads the
Herdr ownership ledger and the selected tmux server's session options. It refreshes live inventory before
inspecting each target. Existing Herdr viewers are kept. Herdr has no qualified
compare-and-close operation, so bulk close never sends `workspace.close`, including
for a record left in the `closing` phase. An intact viewer returns
`conditional_close_unavailable` and a manual inspection/close command bound to its
recorded socket and workspace. Run that command only after inspecting the workspace.
If the exact endpoint or workspace cannot be qualified, the result asks for manual
inspection instead of supplying an ambiguous command. Records remain until confirmed
absence. This does not change the separate single-view `herdr-app` close path.

After an upgrade or reboot, Herdr can restore an older OpenRig workspace without
a corresponding entry in OpenRig's ownership ledger. `no OpenRig rig viewers
recorded` means bulk close found no records for the selected provider and session.
The workspace can still be open in Herdr. If it came back with bare shells, inspect
it on the Herdr server that restored it. Once you've confirmed it's the stale
workspace, close it in Herdr and reopen the rig with `rig terminal open rig:<rig>`.

Unmodified tmux `rig:` viewers are closed (`closed`) while their underlying agent
sessions continue running. A server-side `if-shell -F` compares session identity,
nonce, complete proof option and original window/pane inventory before it selects the close action. Failed
desktop-launch cleanup also requires zero attached clients in that same condition.
Viewer IDs must have tmux's numeric `$`, `@` and `%` forms. Session names and nonces
must contain only ASCII letters, digits, underscore, period, colon or hyphen for
this command path. Other stored values are retained with `ownership_unconfirmed`
(or `cleanup: "unknown"`) instead of being interpolated into tmux syntax. No UUID
shape is required for a nonce. Viewers
with foreign, modified, or mismatched tabs/labels/panes/nonce (including reused
short Herdr IDs after restart) are kept whole (`kept`: `not_separable` or
`ownership_unconfirmed` for Herdr, `ownership_unconfirmed` for tmux). Records
belonging to a different Herdr endpoint, or tmux proof that names a different
endpoint, return `outcome: "kept"` with `code: "different_endpoint"`. Other tmux
servers are not searched. Missing Herdr targets clear their stale records.
Tmux targets that disappear during a close check report `already_gone`; a later
call has no option record to enumerate for an absent session. A missing socket
is an absent server. Permission errors remain unsafe. Unreachable providers or
unconfirmed close results report `provider_unreachable` or `close_pending`. A
corrupt ledger file under `private/terminal-rig-viewers` fails closed
(`corrupt_ledger`, HTTP 500) without overwriting the file.

## Task terminal views

`rig terminal open qitem:<id> --provider herdr --json` opens a derived, read-only
view of the current owners of a local queue episode. The episode includes the
requested row and explicitly linked descendants; only pending, in-progress and
blocked obligations contribute owners. It does not include historical senders,
closed predecessors, parent episodes or siblings. Membership is not input
permission.

The existing daemon endpoints accept the same view:

```text
GET /api/terminal/preview?view=qitem:<id>&provider=herdr
POST /api/terminal/open {"view":"qitem:<id>","provider":"herdr","expectedPlan":"<preview planId>"}
```

Preview and open include `task: {kind:"qitem", id, qitemId, name, complete, issues, members}`. Each member
names its structured `{hostId, nodeId}` key (null when unresolved), seat,
contributing `obligations`, `availability` and `viewerStatus`. Stopped, missing,
external and unresolved remote owners remain visible. Remote queues are not
crawled and no remote tmux socket is guessed. A bounded or damaged lineage is
explicitly incomplete; it is never silently presented as the whole team.

The local lineage read has work limits: 50,000 scanned rows (plus one overflow
sentinel), 8 MiB of encoded lineage, 100,000 links, and 16 KiB per chain record.
It reads one snapshot from the requested task forward, then probes earlier active
obligations using the queue's existing state index and follows references by exact
ID, including closed intermediaries. A child may arrive before its referenced root.
All these reads share the work limits; unrelated older closed history is not scanned.
Only the requested episode is expanded, up to 256 rows. Caller-supplied task IDs
are supported.
Hitting a work limit preserves known members and reports incomplete membership;
it does not claim that an owner outside the scanned history is absent.

Preview and open also include `viewDescriptor: {kind, name}`: `following` for
derived views and `fixed` for a saved layout. A task uses its row summary as
its name, falling back to the qitem ID. The existing preview `view` string is
unchanged. A following view derives membership when requested; it does not
mean an open workspace updates itself.

Preview is read-only. A member without owned viewer provenance is
`not-provisioned`; the ensure operation below can establish a reusable provider
mapping. An explicit open retains the provider's existing workspace behavior;
it does not continuously reconcile the view or change an agent's lifecycle.

## Following one task

`rig terminal open qitem:<id> --follow` keeps one workspace following the
task's current obligation owners. A joining member gets a verified local
viewer tile without taking focus. A departing member loses only its viewer,
after a grace period; the agent and its conversation keep running. The
explanation strip names joins, departures, unavailable terminals and limits.
The first workspace on an empty provider may become focused.

Live following supports **Linux and macOS with Herdr protocol 22**. Admission
checks the live protocol and selected socket, then confirms each pane's IDs,
focus state and foreground attachment. A shell startup `cd` does not change
pane identity; filesystem aliases of the same existing path are accepted.
If a creation response is lost and shell startup changes the directory, Core
may be unable to attribute that pane. It reports uncertainty and does not
repeat the creation.
The detected Herdr version remains visible in provider status. The native
qualification version is 0.9.5; a matching release label alone is not proof of
compatibility, and future protocol numbers are not assumed compatible.

If a new view's platform or protocol cannot support following, Core opens a
labelled **snapshot** instead and disables automatic following. It will not
track later owner changes. Incomplete membership prevents that snapshot from
opening; the result explains why. A failed endpoint/identity read or an existing
canvas stays unconfirmed, preserving it instead of creating a fallback view.
Other providers and selector kinds retain ordinary one-shot open. Use
`--provider herdr --json` to operate without opening a desktop window, and
`--session <name>` to select that endpoint. Typing in a tile can change the
agent's terminal size while you type.

```bash
rig terminal open qitem:example --follow --provider herdr --json
rig terminal open qitem:example --follow --provider herdr --pin reviewer@team
rig terminal open qitem:example --follow --provider herdr --max-tiles 12
rig terminal open qitem:example --follow --provider herdr --suppress reviewer@team --suppression-ms 60000
rig terminal open qitem:example --no-follow
```

`--unpin` and `--unsuppress` reverse those presentation choices. The default
cap is eight tiles; explicitly raising `--max-tiles` overrides it. Pins can
exceed the cap rather than being evicted. A departed tile retained for typed or
unconfirmed input does not consume a slot for joining members. Disabling removes
the saved following selector and keeps the existing layout intact.

The default departure grace is four seconds (`--grace-ms`). A focused leaver
gets another twelve seconds for reading (`--focus-retention-ms`); before its
tile closes, focus moves to a verified surviving member, or to the explanation
strip when none remains. Typed or unconfirmed input keeps the tile, labeled
as no longer participating. Explicit suppression also retains a typed draft.
Pi, terminal and community harness input may be unreadable to the composer
inspector: those tiles remain while input is unconfirmed, even after unpinning.
Each input-retained departure gets one delayed recheck after thirty seconds.
After that, queue or node/session lifecycle events, or an explicit repeat of
the follow command, can reconsider it. Activity hooks do not wake following,
and input is not repeatedly polled. Draft text is never saved.

Following consumes Core events and one-shot retention/suppression deadlines,
not repeated CLI membership queries. Complete empty membership drains the
tiles and preserves the workspace. Once no retained tiles remain, following
stops and the selector releases its active slot; new work does not automatically
restart it. Run `--follow` again to resume the same workspace. An incomplete source, failed provider read
or changed pane/terminal generation retains the previous view and reports
the uncertainty. It never authorizes a blind workspace rebuild or close.
`rig terminal views --json` and `rig terminal status --json` include the saved
active selectors and latest following status. Active selectors and owned viewer provenance
survive daemon restarts; task membership is always re-derived.

The owner-authorized HTTP operation is `POST /api/terminal/follow` with
`{view:"qitem:<id>",provider:"herdr",session?,enabled:true,maxTiles?,pin?,unpin?,
suppress?,unsuppress?,suppressionMs?,graceMs?,focusRetentionMs?,expectedPlan?}`.
Seat controls are arrays of names from the current/retained view. It uses the
existing terminal bearer boundary, like ensure-viewer. The response includes
the stable `workspaceId`, normal open partitions, `viewDescriptor`, and
`following:{id,enabled,state,maxTiles,tiles,events,overflow,nextAt?}`. Presentation
provenance grants no membership or input authority. This is a local native
viewer operation; browser input and remote-host provisioning are separate.

## Ensuring an owner viewer

The owner-facing HTTP operation `POST /api/terminal/viewer/ensure` accepts
`{view:"qitem:<id>", member:{hostId,nodeId}, provider:"herdr", session,
expectedPlan}`. Use a current preview's member key and plan. This explicit
operation uses the daemon's existing terminal bearer and browser boundary;
a bridge must retain its signed-in owner, Origin and expiry controls. It does
not grant authority based on task membership or accept a caller terminal ID.

On a supported Linux or macOS Herdr protocol-22 endpoint, it creates one viewer
or reuses an owned, verified `{workspaceId,paneId,terminalId,readOnly}` mapping.
A repeated/concurrent request does not create another viewer. Each viewer's
private `attach.sh` is kept for provider restarts. `--no-follow` preserves the
workspace and its scripts; stopping Herdr is not proof that its panes are gone.
Core removes only an exact, unedited owned script after confirming its viewer
is absent. Old views that are never reconciled again can therefore accumulate
scripts; there is no cleanup based only on an unreachable provider.

A lost create reply is reconciled before starting anything else; a lost run
reply is checked against the actual foreground process, never blindly repeated. Unknown or
changed terminal identity remains unconfirmed. The operation does not relayout,
close departed viewers, take over control, focus existing panes or launch/stop
agents. A first workspace on an otherwise empty Herdr server may become focused.

Preview remains passive and names `not-provisioned`, `verified` or `unconfirmed`
viewer status. Studio can ensure a new member, add its browser frame, and retain
a pinned leaver labeled as no longer participating. The provider mapping is
small presentation provenance, separate from queue membership. Herdr display
labels are not that provenance. Other providers/platforms remain unsupported
for ensure-viewer until qualified; ordinary open retains its existing behavior.

A tmux window has one size, and a tmux client narrower than it sees only the
left part of each line. So a read-only tile shows its seat without attaching to
it: about once a second it reads the seat's screen with `tmux capture-pane`,
redraws only after tmux records new activity, and lets the tile's own terminal
wrap each line. A read-only tile narrower than the agent's window still shows
whole lines, and showing a seat never changes its size. A rule drawn across the
window is cut to the tile's width. A read-only tile has no scrollback of its
own. (A read-only SSH tile on an isolated local server attaches read-only
instead; see [Replacing a seat's session](#replacing-a-seats-session).) A
writable tile attaches with plain tmux when it opens (see
[Replacing a seat's session](#replacing-a-seats-session)): keys and paste go
through tmux as in any attached client, tmux's prefix works (prefix then `[` to
scroll back, for example), and the tile sizes the window while it's the active
client (in a Herdr view, while it has keyboard focus; see
[Replacing a seat's session](#replacing-a-seats-session)). If the seat's tmux server restarts, a tile shows the seat again only
when the same managed seat returns. The printed manual attach commands are
`tmux attach -t` for a writable tile and `tmux attach -r -t` for a read-only
one, with a local seat's tmux server (`-L <name>` or `-S <path>`) when it
isn't tmux's default socket. For a seat on another host they run over `ssh -t`, and
when the local tmux server is isolated, as `rig terminal attach` on that host.
Observers of a Herdr terminal do not themselves resize
it; a controlling browser can. No cross-version resize guarantee is implied.

To type into a seat without changing its size, send the text through OpenRig
(`rig send`, or `POST /api/transport/send`): it is written to the pane with tmux
buffers and keys, and no client attaches. There is no supported way to attach a
writable client that is sure never to resize the agent's window.


## Following a slice or mission's current work

Use `rig terminal open slice:<name-or-id> --follow --provider herdr` to keep
one workspace following the current destination owners of that slice's active
queue rows. `pending`, `in-progress` and `blocked` rows count. A member can own
several rows; `task.members[].obligations` preserves every row and state.

A slice resolves within the daemon's configured slice index, by exact directory
name or unique frontmatter `id`. Tags must name it exactly: `rig queue create
--slice <name-or-id> ...` associates a row. Handoff inherits those tags unless
replaced; merely linking an untagged child does not associate it. A mission-only
tag does not put a row in every slice. No project is inferred from a tag or the
caller's working directory. A bare name or ID claimed by multiple slices is
`scope_ambiguous`; no first-match scope is selected. Selecting a unique key can
still follow a slice whose other alias is reused: a row carrying that colliding
alias must have exactly one `mission:` tag naming exactly one indexed claimant.
Rows placed in another mission are excluded. Missing, contradictory or otherwise
unplaceable mission/alias tags make the snapshot incomplete, retaining previous
viewers. A unique alias on its own retains exact matching. Flat legacy slices
without an indexed parent mission cannot disambiguate a colliding alias.

Mission views use `mission:<directory-id>`, from the same configured index.
A mission is known when its directory contains `slices/` (even empty) or a
readable `mission.yaml` declaration. Its directory ID is its exact identity;
mission frontmatter is not an alias. Membership is the union of active rows
with that exact `mission:` tag and rows associated with any physically indexed
child slice by its exact name or unique ID. Each row counts once even when it
has both tags. Flat legacy slices without that parent association are not
inferred into a mission. A child's historical status or composition activation
flag does not remove its current obligations from the union. Duplicate mission
IDs are ambiguous. Shared child names/IDs are omitted from bare slice matching;
rows with one indexed claimant mission are placed through their mission tag.
A direct mission tag takes precedence, including work tagged to both missions.
Without that direct tag, a shared-key row with missing, contradictory or
non-claimant mission tags is named in `issues` and makes the snapshot incomplete;
known owners remain.
The launcher reads this same terminal preview and submits its `expectedPlan`
when opening, rather than using the review-agent roster.

Slice and mission keys are case-sensitive and can include Unicode, plus signs and internal
spaces. They cannot be empty or contain slash, backslash, control characters,
or leading/trailing whitespace in the scope reader. The service trims the whole
selector before composition, so a trailing selector space is accepted by
preview/ensure with the same plan; ensure rejects a leading selector space.
Prefer the exact canonical selector in every call. Pass it in JSON or a quoted
CLI argument; encode it once as a GET query value. Do not double-decode it.

Slice previews and open results use `task: {kind:"slice", id, name, complete,
issues, members}`. `id` is the unique frontmatter id, or the directory name when
no id is present. There is no synthetic `qitemId`. Preserve the preview's `view`
for the ensure request. All successful previews, including qitem previews,
include `capabilities: {ensureViewer:boolean}`. True means that the resolved
view/provider implements ensure; the existing member, completeness, owner and
`expectedPlan` checks still apply. A missing capability/task on an older daemon
is unsupported scoped membership, not an empty team.

Mission results use the same shape with `task.kind:"mission"`; `task.id` and
`task.name` are the directory ID, with no synthetic `qitemId`. Ordinary mission
preview/open uses this current-obligation membership too: past participants
without active obligations are excluded, while unavailable current owners
remain named. Follow, preview and ensure share the same authority.

New slice and mission workspaces default to four automatic tiles; `--max-tiles` overrides
that. Qitem views retain their eight-tile default. The full membership and
obligation list remains available when tiles exceed capacity. Pins, drafts,
unknown input and focus retention still protect departed viewers. Closing a
viewer never stops its agent. Opening a tile can change the agent's dimensions.

A known empty slice or mission remains enabled in the same workspace; later associated
work can join it. An incomplete queue read (`task.complete:false` plus `issues`)
retains previous viewers. A missing scope is `scope_not_found`, duplicate scope
identity is `scope_ambiguous`, unreadable/capped index data is `scope_unavailable`,
and an unavailable resolver is `scope_unsupported`. None is authoritative empty.
Ensure of an incomplete snapshot returns `viewer_unconfirmed`; changed plans
return `preview_changed` before provisioning.

Ordinary ownership changes follow queue/session/node events. Node and directory
changes under the primary configured index use the existing filesystem watcher,
with a coalesced scope invalidation event. There is no repeating membership
poll. Structural edits under additional legacy roots, or a filesystem where
watching is unavailable, require `rig`'s existing slice refresh endpoint
`POST /api/slices/refresh` or reopening the view. Missing or unreadable sources
keep prior viewers; they never certify that the work disappeared. That includes
the project catalog: a catalogued project whose own read fails (an unreadable root,
a `project.yaml` or root work source that doesn't parse), or a catalog that can't
be read, is named in a `scope_unavailable` for a scope that isn't found elsewhere.
A project whose root is missing, or whose missions root escapes it, holds no scopes.


Scope identity reads are bounded to 4,096 directory entries, 16 KiB per selected
node-header read, and 8 MiB of source bytes per index generation. The byte budget
counts the bounded read, including text after short frontmatter. An index that
exceeds these limits is too large for this read; use a smaller configured index
or a qitem view. This is separate from unreadable or malformed sources.
Queue membership reads are bounded to 50,000 active rows plus one lookahead,
16 KiB of encoded tags per row and 8 MiB of aggregate encoded tags. They remain
fresh on each render. Identities are reused within a scope-source generation
only while the primary-root watcher is live, existing additional roots are
covered by that root and no catalogued project is unreadable. A source event or explicit refresh invalidates them;
errors discard the cache. Unavailable watching or an existing unwatched legacy
root uses fresh bounded identity reads instead. Missing legacy roots are checked
on each call so an appearing root cannot reuse an older cached identity set.

Error bodies remain authoritative. `scope_unsupported` is HTTP 400,
`scope_not_found` is 404, and `scope_ambiguous`/`scope_unavailable` are 409.
An incomplete queue snapshot is a successful preview with `task.complete:false`;
ensure returns `viewer_unconfirmed` without a provider effect. Unsupported
ensure view kinds now return `view_required` (400), where they previously returned
200 with an error body. Unsupported follow view kinds
retain `follow_view_required` in a 200 `ok:false` body, as before. A changed
preview remains `preview_changed` (409). During automatic refresh a missing or
ambiguous scope retains the existing tiles and names the source problem in the
explanation strip; refresh or reopen it under the current unambiguous key.


## Reading or sending to an expected native conversation

An application that selects an original Claude Code or Codex conversation can opt
into an expected-identity check. The identity is the exact tuple `nodeId`, canonical
`sessionName`, `runtime` (`claude-code` or `codex`) and native `nativeId`. A registry
resume token by itself is not a current-process identity observation.

Read `GET /api/sessions/:sessionName/generation-record-expected` with query fields
`expectedNodeId`, `expectedRuntime`, `expectedNativeId` and optional `sinceBytes`
(with an optional `untilBytes` end and `omit` line types, as on `generation-record`).
It resolves the verified current occupant and native process, opens that native
record, checks its identity, and returns identity and bounded suffix bytes from
the same opened file. Its existing byte cursor and `generationId` semantics match
`generation-record`. Success adds `identityContract:1` and `checkedIdentity`, the
exact expected tuple. Check both before displaying the suffix as that conversation.

Send `POST /api/transport/send-expected` with the ordinary send body and a required
`expectedIdentity` object containing those four fields. The check runs again after
buffer preparation immediately before paste, and before Enter after any wait.
A retained input stores the constraint in its outbox receipt; committed dispatch
and reuse of its delivery ID cannot select a different original conversation or
omit the stored constraint. A delivery ID sent with the expectation names one input:
once it may have been typed, a repeat returns 409 (`delivery_already_attempted`)
and types nothing, and a retry after a positive no-input failure goes once. On
that refusal, `sent:false` and `inputPhase:"not_reached"` describe the refused
request, not the earlier send under the ID: branch on `reason`, and don't make a
fresh ID from those two fields. A new ID is a separate, second input, not a retry.
When the refusal came while an earlier send under the ID was still in progress, that send's own result decides:
if it ended `sent:false` with `inputPhase:"not_reached"` and kept nothing (a now-or-not-at-all refusal keeps no
receipt), retry under the same ID, and it goes once. If that result is unknown or says input may have happened,
inspect the conversation, and don't send the input again under any ID.
Success adds `identityContract:1` and `checkedIdentity`. Retained is not sent;
`checkedIdentity` is an observation at an input boundary, not model consumption.
If replacement is observed after paste, the result reports `inputPhase:"written"`
and `sent:true`, with Enter refused. Inspect that input before deciding what to do.

The optional boolean `deliverNowOrNotAtAll` defaults to false. Set it to true to deliver immediately or report
not sent when a new admission would have to wait, without saving its message or expected-identity constraint
for later delivery. Reusing an existing native ID can return its receipt or `delivery_already_attempted` for a stored
activity condition; neither cancels or withdraws the original pending input. See the
[daemon HTTP client exceptions](daemon-http-clients.md#conditional-terminal-input).
Held seats, protected drafts, busy input leases, idle waits and queued native input still
obey their input checks; this option never bypasses them. If input may already have happened before a later
check refuses it, the result reports `inputPhase:"attempted"` or `"written"` and never retries that input.

Malformed expectations return 400 (`invalid_expected_identity`). A different
observed identity returns 409 (`expected_identity_mismatch`); a missing or
unverified identity returns 409 (`expected_identity_unavailable`). Conflicting
reuse of a delivery ID returns 409 (`delivery_identity_conflict`). No conditional
operation falls back to the replacement. Use these dedicated paths when detecting
conditional endpoint support: older daemons return 404. This does not establish support for
`deliverNowOrNotAtAll`: a daemon that already accepts the endpoint can ignore that field.
Clients requiring now-or-not-at-all delivery must establish option support before sending, for example from a known
build containing it. If support is unknown or absent, report that limitation and do not send the input.
Ordinary reads and sends without an expectation or an ID bound by an earlier
conditional send keep their existing behavior. Reusing a bound ID also carries
its stored constraint when the caller omits the expectation.

While a runtime switch is preparing or confirmed, a conditional send returns
409 `expected_identity_unavailable` with `sent:false` and `inputPhase:"not_reached"`.
It retains neither the input nor the expectation. Retry the conditional endpoint
with the original `expectedIdentity`; an ordinary send is not an identity-bound
retry unless its ID already has a stored constraint. Ordinary sends during the
switch keep their existing retained response.

This is a finite process/record observation followed by a terminal write; tmux has
no atomic native-conversation compare-and-write operation. A native conversation
change after the final observation remains a race. The check does not turn a
terminal attachment into a conversation pin: existing terminal viewers follow
managed pane/session bindings and may display their replacement. Applications
must keep that attachment limit separate from checked record reads and sends.
