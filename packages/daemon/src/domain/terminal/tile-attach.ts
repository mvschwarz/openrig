import { tileAttachArgv078, tileAttachArgv079, tileAttachArgv0710 } from "./earlier-tile-attach.js";
import { tileAttachArgv0711 } from "./earlier-tile-attach-0711.js";
import { pinnedTileAttachArgv0723 } from "./earlier-tile-attach-0723.js";
import { pinnedTileAttachArgv0724 } from "./earlier-tile-attach-0724.js";
import { pinnedTileAttachArgv0726 } from "./earlier-tile-attach-0726.js";
import { WINDOW_SIZE_PRIOR_OPTION } from "../../terminal/window-pin.js";

/** The window options recording a seat's standing size pin, as a writable tile sets it: the seat's width and height. */
export const SEAT_PIN_WIDTH_OPTION = "@openrig-pin-width";
export const SEAT_PIN_HEIGHT_OPTION = "@openrig-pin-height";
/** OpenRig's index in each of the seat session's hook arrays, so a person's own hooks on it are kept. */
export const SEAT_PIN_HOOK_INDEX = 93;
/** tmux's named-variable miss, distinct from a failed session lookup, command or transport. */
export const TMUX_MISSING_NODE_MARKER = "unknown variable: OPENRIG_NODE_ID";

// Keep the probe backoff without postponing a shell's HUP/TERM trap for the entire interval.
const waitBackoff = 'pause_left=$backoff; while [ "$pause_left" -gt 0 ]; do sleep 1 || exit 1; pause_left=$((pause_left - 1)); done;';
const seatProbe = (variable: "probe" | "next") => `${variable}=$("$@" -u display-message -p -t "=$target:" "#{pid} #{session_id}:#{session_name}" 2>/dev/null) || { status=$?; case "$status" in 126|127) exit "$status";; esac; ${variable}=; };`;

/** The shell's positional $0 carries the intended node without changing the tmux/server argument contract. */
export function tileAttachmentNodeId(argv: readonly string[]): string | undefined {
  const tag = argv[3];
  return tag?.startsWith("openrig-tile:") ? tag.slice("openrig-tile:".length) || undefined : undefined;
}

function bindTileToNode(argv: string[], nodeId?: string, retrySeconds = 30): string[] {
  if (!nodeId) return argv;
  argv[3] = `openrig-tile:${nodeId}`;
  // Adopted sessions carry @rigged_node_id, deliberately not the managed-launch environment marker:
  // setting that marker would also grant lifecycle ownership. Prefer a nonempty managed marker, even when foreign.
  const readNode = [
    'attachment_node() { attachment_target=$1; shift;',
    'attachment_marker=$("$@" show-environment -t "$attachment_target" OPENRIG_NODE_ID 2>&1); attachment_status=$?;',
    'case "$attachment_status:$attachment_marker" in 0:OPENRIG_NODE_ID=?*) printf "%s\\n" "$attachment_marker"; return;;',
    `0:OPENRIG_NODE_ID=|0:-OPENRIG_NODE_ID|1:"${TMUX_MISSING_NODE_MARKER}") ;; *) return 1;; esac;`,
    'attachment_marker=$("$@" show-options -qv -t "$attachment_target" @rigged_node_id 2>/dev/null) || attachment_marker=;',
    '[ -n "$attachment_marker" ] || return 1;',
    'printf "OPENRIG_NODE_ID=%s\\n" "$attachment_marker"; };',
  ].join(" ");
  // Non-pinned writable clients used to attach immediately when the first probe was missing. A bound command
  // must wait for both the terminal and its identity before attaching, just like pinned clients and observers.
  argv[2] = argv[2]!.replace('snapshot=$("$@" -u display-message -p -t "=$target:" "#{pid} #{session_id}:#{session_name}" 2>/dev/null) || { exec "$@" -u attach -t "=$target"; }; if [ "${snapshot#*:}" != "$target" ]; then exec "$@" -u attach -t "=$target"; fi;', [
    'snapshot=; backoff=1; trap "exit 0" HUP TERM INT;',
    'printf "%s\\n" "Waiting for $target; close this tile to stop waiting.";',
    'while [ -z "$snapshot" ]; do', seatProbe("probe"),
    'if [ "${probe#*:}" = "$target" ]; then snapshot=$probe; break; fi;',
    waitBackoff, `if [ "$backoff" -lt ${retrySeconds} ]; then backoff=$((backoff + 1)); fi;`, 'done;',
  ].join(" "));
  argv[2] = argv[2]!.replace('case "$node" in OPENRIG_NODE_ID=?*) ;; *) node=;; esac;', [
    'case "$node" in OPENRIG_NODE_ID=?*) ;; *) node=;; esac;',
    'if [ "$node" != "OPENRIG_NODE_ID=${0#openrig-tile:}" ]; then printf "%s\\n" "Seat identity changed for $target; reopen its view."; exit 1; fi;',
  ].join(" "));
  // The final startup read belongs to the retry transition too. Its verified result is carried out of the loop;
  // losing identity between the two preflight reads must wait, not end a restored tile.
  argv[2] = argv[2]!.replace('node=$("$@" show-environment -t "${snapshot#* }" OPENRIG_NODE_ID 2>/dev/null) || node=;', 'node=$probe_node;');
  // A restored command can see a newly created tmux session before its managed environment is ready.
  // Keep that unknown private; neither an observer nor a writable client may bind to it yet.
  argv[2] = argv[2]!.replace('if [ "${probe#*:}" = "$target" ]; then snapshot=$probe; break; fi;', [
    'if [ "${probe#*:}" = "$target" ]; then',
    'probe_session=${probe%%:*}; probe_node=$("$@" show-environment -t "${probe_session#* }" OPENRIG_NODE_ID 2>/dev/null) || probe_node=;',
    'case "$probe_node" in OPENRIG_NODE_ID=?*) ;; *) probe_node=;; esac;',
    'if [ -n "$probe_node" ]; then',
    'if [ "$probe_node" != "OPENRIG_NODE_ID=${0#openrig-tile:}" ]; then printf "%s\\n" "Seat identity changed for $target; reopen its view."; exit 1; fi;',
    'probe_node=$("$@" show-environment -t "${probe_session#* }" OPENRIG_NODE_ID 2>/dev/null) || probe_node=;',
    'case "$probe_node" in OPENRIG_NODE_ID=?*) ;; *) probe_node=;; esac;',
    'if [ -n "$probe_node" ]; then',
    'if [ "$probe_node" != "OPENRIG_NODE_ID=${0#openrig-tile:}" ]; then printf "%s\\n" "Seat identity changed for $target; reopen its view."; exit 1; fi;',
    'snapshot=$probe; break; fi; fi;',
    'if [ "$identity_waiting_for" != "$probe_session" ]; then printf "%s\\n" "Found $target; waiting for its OpenRig identity."; identity_waiting_for=$probe_session; fi; fi;',
  ].join(" "));
  // Keep observers' server/activity/identity/capture frame, using the same identity source as attach and giveback.
  argv[2] = argv[2]!.replace(
    'r=$("$@" display-message -p -t "$t" "#{pid} #{window_activity}" \\; show-environment -t "$t" OPENRIG_NODE_ID \\; capture-pane -p -e -t "$t" 2>/dev/null)',
    'r=$({ "$@" display-message -p -t "$t" "#{pid} #{window_activity}" && attachment_node "$t" "$@" && "$@" capture-pane -p -e -t "$t"; } 2>/dev/null)',
  ).replace('if [ "$a" != "$last" ] || [ -n "$again" ]; then',
    'here "$@" || break; if [ "$a" != "$last" ] || [ -n "$again" ]; then')
    .replaceAll(/"\$@" show-environment -t ("[^"]*") OPENRIG_NODE_ID/g, 'attachment_node $1 "$@"');
  argv[2] = `${readNode} ${argv[2]}`;
  return argv;
}

/** Every view's writable tiles and observers use UTF-8, local and SSH, including when the tile shell has no locale.
 * Writable tiles are native sizing clients: tmux's latest active client controls the PTY, including on resize.
 * Once attached, tmux handles keys/paste directly; no capture mirror, replay buffer or idle detacher.
 * A Herdr view's writable tiles pin their seat instead (`pinnedTileAttachArgv`).
 * Cross-rig read-only tiles retain their observer view and never type into or resize the source seat. */
export function tileAttachArgv(
  tmux: string, server: readonly string[], session: string, readOnly: boolean,
  retrySeconds = 30, idleSeconds = 30, nodeId?: string,
): string[] {
  return bindTileToNode(waitingTileAttachArgv(tmux, server, session, readOnly, retrySeconds, idleSeconds), nodeId, retrySeconds);
}

/** An SSH saved member without a registered node cannot authorize a future first session by name.
 * It may observe an existing session, but a missing first probe ends before any name-based capture. */
export function existingReadOnlyTileAttachArgv(tmux: string, server: readonly string[], session: string): string[] {
  const argv = utf8TileAttachArgv(tmux, server, session, true);
  argv[2] = argv[2]!
    .replace('|| { open "=$target" "$@"; exec "$@" has-session -t "=$target"; };', '|| exit $?;')
    .replace('if [ "${snapshot#*:}" != "$target" ]; then open "=$target" "$@"; exec "$@" has-session -t "=$target"; fi;',
      'if [ "${snapshot#*:}" != "$target" ]; then exit 1; fi;');
  return argv;
}

/** Pre-identity persistent-wait command, retained exactly for kept-tile recognition. */
function waitingTileAttachArgv(
  tmux: string, server: readonly string[], session: string, readOnly: boolean,
  retrySeconds = 30, idleSeconds = 30,
): string[] {
  const argv = utf8TileAttachArgv(tmux, server, session, readOnly, retrySeconds, idleSeconds);
  if (readOnly) {
    // Keep the historical generator frozen. The observer's capture/identity logic stays the same;
    // only its missing-seat waits persist, including when Herdr restores it before OpenRig starts.
    argv[2] = argv[2]!
      .replace(`snapshot=$("$@" -u display-message -p -t "=$target:" "#{pid} #{session_id}:#{session_name}" 2>/dev/null) || { open "=$target" "$@"; exec "$@" has-session -t "=$target"; }; if [ "\${snapshot#*:}" != "$target" ]; then open "=$target" "$@"; exec "$@" has-session -t "=$target"; fi;`, [
        'snapshot=; backoff=1; trap "exit 0" HUP TERM INT;',
        'printf "%s\\n" "Waiting for $target; close this tile to stop waiting.";',
        'while [ -z "$snapshot" ]; do',
        seatProbe("probe"),
        'if [ "${probe#*:}" = "$target" ]; then snapshot=$probe; break; fi;',
        waitBackoff,
        `if [ "$backoff" -lt ${retrySeconds} ]; then backoff=$((backoff + 1)); fi;`,
        'done;',
      ].join(" "))
      .replace(`left=${retrySeconds};`, 'backoff=1;')
      .replace('while [ "$left" -gt 0 ]; do', 'while :; do')
      .replace('next=$("$@" -u display-message -p -t "=$target:" "#{pid} #{session_id}:#{session_name}" 2>/dev/null) || next=;', seatProbe("next"))
      .replace('sleep 1; left=$((left - 1));', `${waitBackoff} if [ "$backoff" -lt ${retrySeconds} ]; then backoff=$((backoff + 1)); fi;`)
      .replace('if [ "$left" -eq 0 ]; then printf "%s\\n" "No replacement for $target; reopen the view with rig terminal open."; exit 0; fi;', '');
  }
  return argv;
}

/** 0.8.0's exact UTF-8 generators, retained for kept-tile recognition. */
function utf8TileAttachArgv(
  tmux: string, server: readonly string[], session: string, readOnly: boolean,
  retrySeconds = 30, idleSeconds = 30,
): string[] {
  // Every view's local and SSH tiles are UTF-8 even without a locale. Keep the frozen generators unchanged.
  const argv = readOnly ? tileAttachArgv0711(tmux, server, session, true, retrySeconds, idleSeconds)
    : tileAttachArgv0710(tmux, server, session, false, retrySeconds);
  // Session names must survive the exact-name probes, including in capture-only observers.
  argv[2] = argv[2]!.replaceAll('"$@" display-message -p -t "=$target:"', '"$@" -u display-message -p -t "=$target:"');
  if (!readOnly) argv[2] = argv[2]!.replaceAll('"$@" attach', '"$@" -u attach');
  return argv;
}

/** Whether a kept tile is the one an earlier release generated for the same seat: exactly the command 0.8.0's, 0.7.30's, 0.7.26's, 0.7.24's or
 * 0.7.23's pinned writable tile, pre-reflow 0.7.11's, 0.7.10's, 0.7.9's, or 0.7.5-0.7.8's, script makes for the current
 * tile's session, tmux, server and read-only intent. An upgrade changes only OpenRig's own script; any other difference,
 * an edited script included, is a different attachment. */
export function earlierTileAttachment(kept: readonly string[], current: readonly string[], readOnly: boolean): boolean {
  if (current.length < 6) return false;
  const [session, tmux, ...server] = current.slice(4) as [string, string, ...string[]];
  const pinned0730 = (t: string, s: readonly string[], n: string, ro: boolean) => ro ? [] : makePinnedTileAttachArgv(t, s, n, 30, false);
  const pinned080 = (t: string, s: readonly string[], n: string, ro: boolean) => ro ? [] : makePinnedTileAttachArgv(t, s, n, 30, true);
  const observer080 = (t: string, s: readonly string[], n: string, ro: boolean) => ro ? utf8TileAttachArgv(t, s, n, true) : [];
  const previousPinned = (t: string, s: readonly string[], n: string, ro: boolean) => ro ? [] : makePinnedTileAttachArgv(t, s, n, 30, true, true);
  const pinned0726 = (t: string, s: readonly string[], n: string, ro: boolean) => ro ? [] : pinnedTileAttachArgv0726(t, s, n);
  const pinned0724 = (t: string, s: readonly string[], n: string, ro: boolean) => ro ? [] : pinnedTileAttachArgv0724(t, s, n);
  const pinned0723 = (t: string, s: readonly string[], n: string, ro: boolean) => ro ? [] : pinnedTileAttachArgv0723(t, s, n);
  return [waitingTileAttachArgv, previousPinned, observer080, pinned080, pinned0730, pinned0726, pinned0724, pinned0723, tileAttachArgv0711, tileAttachArgv0710, tileAttachArgv079, tileAttachArgv078].some((make) => {
    const earlier = make(tmux, server, session, readOnly);
    return earlier.length === kept.length && earlier.every((word, i) => word === kept[i]);
  });
}

/** A Herdr view's writable tile: 0.7.10's attach and follow, with the seat pinned before each attach (`pin`).
 * A writable tile is a tmux client of its seat, and tmux sizes a window from its latest client (`window-size latest`), so a
 * Herdr tile used to resize the agent to the tile, where it stayed after the tile closed; `attach -f ignore-size` doesn't
 * help, since tmux sizes a window from ignore-size clients when no other client does. So before each attach (the first one,
 * and every re-attach to a replacement session or after a Herdr restart), the tile:
 * - pins a window that isn't `manual` at its size then: `window-size manual`, the size in @openrig-pin-width/-height. A `manual`
 *   window without that record is someone else's fixed size and is left alone, hooks included. A window no client has
 *   ever sized, in a session created without a size of its own (as OpenRig creates seats), is still at tmux's default
 *   creation size, which nobody chose: it is pinned at the tile's own size instead, less the seat's status lines;
 * - sets the seat session's hooks at index 93: `client-focus-in` fits the window to the focused client, `client-focus-out`
 *   and `client-detached` give the recorded size back. `client-resized` follows only a client that received focus. The focused client is
 *   the hook's own (`#{hook_client}`, tmux 3.3 and later), since a client format there can name another seat's tile.
 *   Without it (an older tmux, or a read that fails) the fit uses that format, as before. Each acts only while the window is still `manual` with the record,
 *   so unsetting `window-size` is a whole unpin until the next tile attach, and not while a temporary window pin (a web
 *   terminal's or a readable capture's, `window-pin.ts`) holds the window after an unpin. The resize runs in run-shell, since a hook's
 *   own arguments aren't format-expanded; the hooks use formats only, never a shell variable. A hook whose guard is false
 *   still succeeds, since run-shell shows a failed command in view mode over the seat's pane;
 * - gives the recorded size back itself, under the hooks' guard, whenever its attach ends and on a hangup or TERM (`giveback`).
 *   A client that exits gracefully, as on a hangup, leaves its session before tmux runs `client-detached`, so that hook
 *   runs in another session's context and the seat's own hook isn't read. The hook stays for a client killed outright.
 * Focus reaches tmux only with its focus-events option on; without it the seat simply keeps its size. No client is fitted
 * on attach: tmux counts a new client as focused before any focus event, which would resize the seat on every attach.
 * A tile that can't read or set the pin attaches anyway, as before. */
// Herdr is a UTF-8 terminal even when its tile has no locale. Each attaching client must request UTF-8.
export function pinnedTileAttachArgv(
  tmux: string, server: readonly string[], session: string,
  retrySeconds = 30, nodeId?: string,
): string[] {
  return bindTileToNode(makePinnedTileAttachArgv(tmux, server, session, retrySeconds, true, true, true), nodeId, retrySeconds);
}

function makePinnedTileAttachArgv(
  tmux: string, server: readonly string[], session: string, retrySeconds: number, followResizes: boolean, waitForSeat = false, ownedGiveback = false,
): string[] {
  const w = SEAT_PIN_WIDTH_OPTION;
  const h = SEAT_PIN_HEIGHT_OPTION;
  const owner = "@openrig-pin-focused-client";
  const sameClient = `#{&&:#{hook_client},#{==:#{hook_client},#{${owner}}}}`;
  const pinned = `#{&&:#{${w}},#{&&:#{==:#{window-size},manual},#{==:#{${WINDOW_SIZE_PRIOR_OPTION}},}}}`;
  const remember = String.raw`if-shell -F \"${pinned}\" { set-option -wF ${owner} \"#{hook_client}\" }`;
  const forget = String.raw`if-shell -F \"${sameClient}\" \"set-option -wu ${owner}\"`;
  const hook = (name: string, command: string) =>
    String.raw`"$@" set-hook -t "$sid" "${name}[${SEAT_PIN_HOOK_INDEX}]" "${command}" 2>/dev/null;`;
  // Keep focus, resize and blur writes in tmux's notification order.
  const resize = (x: string, y: string) =>
    String.raw`run-shell${followResizes ? "" : " -b"} $q$g$r -x \"${x}\" -y \"${y}\" || true$q`;
  const own = (format: string) => `#{${format}}`;
  // The hook's own client's value, read back for that client (l: leaves the format for display-message to expand; ##
  // would break the conditional's braces); where tmux sets no hook_client (before 3.3), the plain format as before. The
  // choice is tmux's own conditional, since an unknown client makes display-message print nothing rather than fail.
  const focused = (format: string) =>
    String.raw`#{?hook_client,\$(\"$1\" -S \"#{socket_path}\" display-message -c \"#{hook_client}\" -p \"#{l:#{${format}}}\" 2>/dev/null),#{${format}}}`;
  const fit = resize(focused("client_width"), focused("client_height"));
  const restore = (followResizes ? forget + " ; " : "") + resize(own(w), own(h));
  const givebackGuard = ownedGiveback ? [
    '[ "$pin_owned" = 1 ] || return 0; pin_owned=;',
    'current=$("$@" display-message -p -t "${snapshot#* }:" "#{pid} #{session_id}" 2>/dev/null) || return 0;',
    '[ "$current" = "$snapshot" ] || return 0;',
    '[ -z "$node" ] || [ "$("$@" show-environment -t "${snapshot#* }" OPENRIG_NODE_ID 2>/dev/null)" = "$node" ] || return 0; ',
  ].join(" ") : "";
  // No apostrophes or control characters in the script: Herdr also stores this
  // argv as its restart command. All external values stay positional arguments; the hooks' quote comes from printf.
  const script = [
    'target=$1; shift;',
    // pin <window target> <tmux and server args...>: read the seat's window, pin it if it isn't manual, set its hooks.
    // The tile's own size (rows, then columns) is read from its terminal here, before the pipe below takes stdin.
    String.raw`pin() { s=$1; shift; tsz=$(stty size 2>/dev/null) || tsz=; "$@" display-message -p -t "$s" "#{session_id} #{window_id} #{window_width} #{window_height} #{window-size} #{status} a#{session_last_attached} #{${w}}" 2>/dev/null | {`,
    'read -r sid wid ww wh ws st la pw || exit 0;',
    'case "$ws" in manual) [ -n "$pw" ] || exit 0;; *)',
    // Never sized: no client has attached and the session was created without a size, so the window is still at tmux's
    // default creation size, which nobody chose. It takes the tile's size, less the seat's status lines.
    'if [ "$la" = a ] && [ -z "$("$@" show-options -qv -t "$sid" default-size 2>/dev/null)" ]; then case "$tsz" in [1-9]*" "[1-9]*) case "$st" in off) sl=0;; on) sl=1;; *) sl=$st;; esac; th=$((${tsz% *} - sl)); [ "$th" -gt 0 ] && ww=${tsz#* } && wh=$th;; esac; fi;',
    // `manual` alone sizes a window from its creation size or last resize-window, not its current size: resize it too.
    `"$@" set-option -w -t "$wid" ${w} "$ww" 2>/dev/null && "$@" set-option -w -t "$wid" ${h} "$wh" 2>/dev/null && "$@" set-option -w -t "$wid" window-size manual 2>/dev/null && "$@" resize-window -t "$wid" -x "$ww" -y "$wh" 2>/dev/null || exit 0;; esac;`,
    String.raw`q=$(printf "\047"); r="\"$1\" -S \"#{socket_path}\" resize-window -t \"#{window_id}\""; g="[ -n \"#{${w}}\" ] && [ \"#{window-size}\" = manual ] && [ -z \"#{${WINDOW_SIZE_PRIOR_OPTION}}\" ] && ";`,
    hook("client-focus-in", (followResizes ? remember + " ; " : "") + fit),
    ...(followResizes ? [
      // A departed client's terminal name can be reused by a new, still-unfocused client.
      hook("client-attached", forget),
      hook("client-resized", String.raw`if-shell -F \"${sameClient}\" { ${fit} }`),
    ] : []),
    hook("client-focus-out", restore),
    hook("client-detached", restore),
    '}; };',
    // giveback <tmux and server args...>: the seat's recorded size back, under the hooks' guard. Each value is read with a
    // letter before it, so an empty one can't shift the rest.
    // Once an attach ends, cleanup no longer owns a pin. Also reject a server/session-ID reuse
    // while an attach is ending, before reading or restoring any recorded dimensions.
    `giveback() { ${givebackGuard}"$@" display-message -p -t "\${snapshot#* }:" "#{window_id} #{window-size} w#{${w}} h#{${h}} p#{${WINDOW_SIZE_PRIOR_OPTION}}" 2>/dev/null | {`,
    'read -r gid gws gw gh gp || exit 0;',
    '[ "$gws" = manual ] && [ "$gw" != w ] && [ "$gp" = p ] && "$@" resize-window -t "$gid" -x "${gw#w}" -y "${gh#h}" 2>/dev/null; }; };',
    ...(waitForSeat ? [
      'snapshot=; backoff=1; trap "exit 0" HUP TERM INT;',
      'printf "%s\\n" "Waiting for $target; close this tile to stop waiting.";',
      'while [ -z "$snapshot" ]; do',
    ] : [`wait_left=${retrySeconds}; snapshot=;`, 'while [ "$wait_left" -gt 0 ]; do']),
    waitForSeat ? seatProbe("probe") : 'probe=$("$@" -u display-message -p -t "=$target:" "#{pid} #{session_id}:#{session_name}" 2>/dev/null) || probe=;',
    'if [ "${probe#*:}" = "$target" ]; then snapshot=$probe; break; fi;',
    ...(waitForSeat ? [
      waitBackoff,
      `if [ "$backoff" -lt ${retrySeconds} ]; then backoff=$((backoff + 1)); fi;`,
    ] : ['sleep 1; wait_left=$((wait_left - 1));']),
    'done;',
    ...(!waitForSeat ? ['if [ -z "$snapshot" ]; then exec "$@" -u attach -t "=$target"; fi;'] : []),
    'snapshot=${snapshot%%:*};',
    // From here the seat is known: a hangup or TERM ends the tile with its size given back.
    'trap "giveback \\"\\$@\\"; exit 0" HUP TERM;',
    'node=$("$@" show-environment -t "${snapshot#* }" OPENRIG_NODE_ID 2>/dev/null) || node=;',
    'case "$node" in OPENRIG_NODE_ID=?*) ;; *) node=;; esac;',
    'if [ -z "$node" ]; then',
    'printf "%s\\n" "No managed identity for $target; reopen this view after replacement.";',
    `${ownedGiveback ? "pin_owned=1; " : ""}pin "\${snapshot#* }:" "$@"; "$@" -u attach -t "\${snapshot#* }"; status=$?; giveback "$@"; exit $status; fi;`,
    'while :; do',
    `${ownedGiveback ? "pin_owned=1; " : ""}pin "\${snapshot#* }:" "$@"; "$@" -u attach -t "\${snapshot#* }"; giveback "$@";`,
    ...(waitForSeat ? ['backoff=1; same=0;', 'while :; do'] : [`left=${retrySeconds}; same=0;`, 'while [ "$left" -gt 0 ]; do']),
    waitForSeat ? seatProbe("next") : 'next=$("$@" -u display-message -p -t "=$target:" "#{pid} #{session_id}:#{session_name}" 2>/dev/null) || next=;',
    'if [ "${next#*:}" = "$target" ]; then next=${next%%:*}; else next=; fi;',
    'if [ -n "$next" ]; then',
    'identity=$("$@" show-environment -t "${next#* }" OPENRIG_NODE_ID 2>/dev/null) || identity=;',
    // A session can disappear between the two metadata reads; unknown waits.
    'if [ -n "$identity" ]; then',
    'if [ "$identity" != "$node" ]; then printf "%s\\n" "Seat identity changed for $target; reopen its view."; exit 1; fi;',
    'if [ "$next" != "$snapshot" ]; then snapshot=$next; break; fi;',
    // The stop adapter detaches BEFORE killing. Give that kill a chance to
    // finish; an ordinary Ctrl-b d leaves the original alive and ends the tile.
    'same=$((same + 1)); if [ "$same" -ge 3 ]; then exit 0; fi;',
    'else same=0; fi; else same=0; fi;',
    ...(waitForSeat ? [
      waitBackoff,
      `if [ "$backoff" -lt ${retrySeconds} ]; then backoff=$((backoff + 1)); fi;`,
    ] : ['sleep 1; left=$((left - 1));']),
    'done;',
    ...(!waitForSeat ? ['if [ "$left" -eq 0 ]; then printf "%s\\n" "No replacement for $target; reopen the view with rig terminal open."; exit 0; fi;'] : []),
    'done',
  ].join(" ");
  return ["/bin/sh", "-c", script, "openrig-tile", session, tmux, ...server];
}
