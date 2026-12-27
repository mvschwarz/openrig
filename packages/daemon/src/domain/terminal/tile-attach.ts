import { tileAttachArgv078, tileAttachArgv079, tileAttachArgv0710 } from "./earlier-tile-attach.js";
import { tileAttachArgv0711 } from "./earlier-tile-attach-0711.js";
import { pinnedTileAttachArgv0723 } from "./earlier-tile-attach-0723.js";
import { pinnedTileAttachArgv0724 } from "./earlier-tile-attach-0724.js";
import { pinnedTileAttachArgv0726 } from "./earlier-tile-attach-0726.js";
import { WINDOW_SIZE_PRIOR_OPTION, readPinSizing, withWindowPin, type PinTmux } from "../../terminal/window-pin.js";

/** The size from before a Studio fit, as the fit records it beside its pin (TerminalSessionBroker FIT_BEFORE_OPTION; not imported, since the
 *  broker imports this file). */
const FIT_BEFORE = "@openrig-fit-before";
/** The window options recording a seat's standing size pin, as a writable tile sets it: the seat's width and height. */
export const SEAT_PIN_WIDTH_OPTION = "@openrig-pin-width";
export const SEAT_PIN_HEIGHT_OPTION = "@openrig-pin-height";
/** OpenRig's index in each of the seat session's hook arrays, so a person's own hooks on it are kept. */
export const SEAT_PIN_HOOK_INDEX = 93;

/** Every view's writable tiles and observers use UTF-8, local and SSH, including when the tile shell has no locale.
 * Writable tiles are native sizing clients: tmux's latest active client controls the PTY, including on resize.
 * Once attached, tmux handles keys/paste directly; no capture mirror, replay buffer or idle detacher.
 * A Herdr view's writable tiles pin their seat instead (`pinnedTileAttachArgv`).
 * Cross-rig read-only tiles retain their observer view and never type into or resize the source seat. */
export function tileAttachArgv(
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

/** Whether a kept tile is the one an earlier release generated for the same seat: exactly the command 0.7.30's, 0.7.26's, 0.7.24's or
 * 0.7.23's pinned writable tile, pre-reflow 0.7.11's, 0.7.10's, 0.7.9's, or 0.7.5-0.7.8's, script makes for the current
 * tile's session, tmux, server and read-only intent. An upgrade changes only OpenRig's own script; any other difference,
 * an edited script included, is a different attachment. */
export function earlierTileAttachment(kept: readonly string[], current: readonly string[], readOnly: boolean): boolean {
  if (current.length < 6) return false;
  const [session, tmux, ...server] = current.slice(4) as [string, string, ...string[]];
  const pinned0730 = (t: string, s: readonly string[], n: string, ro: boolean) => ro ? [] : makePinnedTileAttachArgv(t, s, n, 30, false);
  // 0.8.4's pinned writable tile: Herdr tiles attach plain since (tmux sizes the window whenever no Studio fit holds it).
  const pinned084 = (t: string, s: readonly string[], n: string, ro: boolean) => ro ? [] : pinnedTileAttachArgv(t, s, n);
  const pinned0726 = (t: string, s: readonly string[], n: string, ro: boolean) => ro ? [] : pinnedTileAttachArgv0726(t, s, n);
  const pinned0724 = (t: string, s: readonly string[], n: string, ro: boolean) => ro ? [] : pinnedTileAttachArgv0724(t, s, n);
  const pinned0723 = (t: string, s: readonly string[], n: string, ro: boolean) => ro ? [] : pinnedTileAttachArgv0723(t, s, n);
  return [pinned084, pinned0730, pinned0726, pinned0724, pinned0723, tileAttachArgv0711, tileAttachArgv0710, tileAttachArgv079, tileAttachArgv078].some((make) => {
    const earlier = make(tmux, server, session, readOnly);
    return earlier.length === kept.length && earlier.every((word, i) => word === kept[i]);
  });
}

/** A window an earlier release's Herdr tile pinned (`window-size manual` with the tile's size record, and no OpenRig window pin holding
 * it) gets its own sizing back, and the records go. Herdr tiles attach plain now: whenever no Studio fit holds the window, tmux's own
 * `latest` rule sizes it to the client that gains focus or types, and a closed tile can no longer leave it fixed with nobody holding it.
 * The old tile's hooks may stay on the session, but each acts only while the record is there, so they do nothing. A person's own fixed
 * window (manual with no tile record) and a window a live OpenRig pin holds are left alone. A pin record whose holders are all gone (a
 * daemon that stopped mid-fit over a tile's pin) doesn't hold it: that record goes too, with the size from before that fit put back.
 * Resolves to whether it unpinned. */
export async function unpinTileWindow(tmux: PinTmux & { resizeWindow?(target: string, cols: number, rows: number): Promise<unknown> }, target: string): Promise<boolean> {
  const tile = await tmux.readWindow?.(target, SEAT_PIN_WIDTH_OPTION).catch(() => null);
  if (!tile || !/^[1-9]\d{0,3}$/.test(tile.userOption.trim())) return false;   // a tile records the seat's width, a whole number
  return withWindowPin(tile.id, async () => {
    if ((await tmux.readWindow?.(tile.id, WINDOW_SIZE_PRIOR_OPTION).catch(() => null))?.userOption.trim()) {
      const sizing = await readPinSizing(tmux, tile.id);
      if (!sizing || sizing.holders.length > 0) return false;
      const before = /^(\d{1,4})x(\d{1,4})$/.exec((await tmux.readWindow?.(tile.id, FIT_BEFORE).catch(() => null))?.userOption.trim() ?? "");
      if (before) await tmux.resizeWindow?.(tile.id, Number(before[1]), Number(before[2])).catch(() => {});
      for (const option of [WINDOW_SIZE_PRIOR_OPTION, FIT_BEFORE]) await tmux.restoreWindowOption?.(tile.id, option, null).catch(() => {});
    }
    if ((await tmux.getWindowLocalOption?.(tile.id, "window-size").catch(() => undefined)) === "manual") {
      const restored = await tmux.restoreWindowOption?.(tile.id, "window-size", null).catch(() => null);
      if (!restored?.ok) return false;
    }
    for (const option of [SEAT_PIN_WIDTH_OPTION, SEAT_PIN_HEIGHT_OPTION, "@openrig-pin-focused-client"]) {
      await tmux.restoreWindowOption?.(tile.id, option, null).catch(() => {});
    }
    return true;
  });
}

/** 0.8.4's Herdr writable tile (no longer composed; kept so a kept tile running it is recognized and replaced): 0.7.10's attach and
 * follow, with the seat pinned before each attach (`pin`).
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
  retrySeconds = 30,
): string[] {
  return makePinnedTileAttachArgv(tmux, server, session, retrySeconds, true);
}

function makePinnedTileAttachArgv(
  tmux: string, server: readonly string[], session: string, retrySeconds: number, followResizes: boolean,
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
    `giveback() { "$@" display-message -p -t "\${snapshot#* }:" "#{window_id} #{window-size} w#{${w}} h#{${h}} p#{${WINDOW_SIZE_PRIOR_OPTION}}" 2>/dev/null | {`,
    'read -r gid gws gw gh gp || exit 0;',
    '[ "$gws" = manual ] && [ "$gw" != w ] && [ "$gp" = p ] && "$@" resize-window -t "$gid" -x "${gw#w}" -y "${gh#h}" 2>/dev/null; }; };',
    `wait_left=${retrySeconds}; snapshot=;`,
    'while [ "$wait_left" -gt 0 ]; do',
    'probe=$("$@" -u display-message -p -t "=$target:" "#{pid} #{session_id}:#{session_name}" 2>/dev/null) || probe=;',
    'if [ "${probe#*:}" = "$target" ]; then snapshot=$probe; break; fi;',
    'sleep 1; wait_left=$((wait_left - 1));',
    'done;',
    'if [ -z "$snapshot" ]; then exec "$@" -u attach -t "=$target"; fi;',
    'snapshot=${snapshot%%:*};',
    // From here the seat is known: a hangup or TERM ends the tile with its size given back.
    'trap "giveback \\"\\$@\\"; exit 0" HUP TERM;',
    'node=$("$@" show-environment -t "${snapshot#* }" OPENRIG_NODE_ID 2>/dev/null) || node=;',
    'case "$node" in OPENRIG_NODE_ID=?*) ;; *) node=;; esac;',
    'if [ -z "$node" ]; then',
    'printf "%s\\n" "No managed identity for $target; reopen this view after replacement.";',
    'pin "${snapshot#* }:" "$@"; "$@" -u attach -t "${snapshot#* }"; status=$?; giveback "$@"; exit $status; fi;',
    'while :; do',
    'pin "${snapshot#* }:" "$@"; "$@" -u attach -t "${snapshot#* }"; giveback "$@";',
    `left=${retrySeconds}; same=0;`,
    'while [ "$left" -gt 0 ]; do',
    'next=$("$@" -u display-message -p -t "=$target:" "#{pid} #{session_id}:#{session_name}" 2>/dev/null) || next=;',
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
    'sleep 1; left=$((left - 1));',
    'done;',
    'if [ "$left" -eq 0 ]; then printf "%s\\n" "No replacement for $target; reopen the view with rig terminal open."; exit 0; fi;',
    'done',
  ].join(" ");
  return ["/bin/sh", "-c", script, "openrig-tile", session, tmux, ...server];
}
