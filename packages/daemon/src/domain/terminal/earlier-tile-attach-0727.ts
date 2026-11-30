// Frozen no-UTF-8 pinned tile for exact upgrade recognition, as v0.7.26 and 0.7.27 generated it
// (tile-attach.ts at 4be3acf7). Literal options keep future live constants from changing historical commands.
export function pinnedTileAttachArgv0727(
  tmux: string, server: readonly string[], session: string,
  retrySeconds = 30,
): string[] {
  const w = "@openrig-pin-width";
  const h = "@openrig-pin-height";
  const index = 93;
  const prior = "@openrig-window-size-prior";
  const hook = (name: string, x: string, y: string) =>
    String.raw`"$@" set-hook -t "$sid" "${name}[${index}]" "run-shell -b $q$g$r -x \"${x}\" -y \"${y}\"$q" 2>/dev/null;`;
  const own = (format: string) => `#{${format}}`;
  // The hook's own client's value, read back for that client (l: leaves the format for display-message to expand; ##
  // would break the conditional's braces); where tmux sets no hook_client (before 3.3), the plain format as before. The
  // choice is tmux's own conditional, since an unknown client makes display-message print nothing rather than fail.
  const focused = (format: string) =>
    String.raw`#{?hook_client,\$(\"$1\" -S \"#{socket_path}\" display-message -c \"#{hook_client}\" -p \"#{l:#{${format}}}\" 2>/dev/null),#{${format}}}`;
  // No apostrophes or control characters in the script: Herdr also stores this
  // argv as its restart command. All external values stay positional arguments; the hooks' quote comes from printf.
  const script = [
    'target=$1; shift;',
    // pin <window target> <tmux and server args...>: read the seat's window, pin it if it isn't manual, set its hooks.
    String.raw`pin() { s=$1; shift; "$@" display-message -p -t "$s" "#{session_id} #{window_id} #{window_width} #{window_height} #{window-size} #{${w}}" 2>/dev/null | {`,
    'read -r sid wid ww wh ws pw || exit 0;',
    `case "$ws" in manual) [ -n "$pw" ] || exit 0;; *) "$@" set-option -w -t "$wid" ${w} "$ww" 2>/dev/null && "$@" set-option -w -t "$wid" ${h} "$wh" 2>/dev/null && "$@" set-option -w -t "$wid" window-size manual 2>/dev/null || exit 0;; esac;`,
    String.raw`q=$(printf "\047"); r="\"$1\" -S \"#{socket_path}\" resize-window -t \"#{window_id}\""; g="[ -n \"#{${w}}\" ] && [ \"#{window-size}\" = manual ] && [ -z \"#{${prior}}\" ] && ";`,
    hook("client-focus-in", focused("client_width"), focused("client_height")),
    hook("client-focus-out", own(w), own(h)),
    hook("client-detached", own(w), own(h)),
    '}; };',
    // giveback <tmux and server args...>: the seat's recorded size back, under the hooks' guard. Each value is read with a
    // letter before it, so an empty one can't shift the rest.
    `giveback() { "$@" display-message -p -t "\${snapshot#* }:" "#{window_id} #{window-size} w#{${w}} h#{${h}} p#{${prior}}" 2>/dev/null | {`,
    'read -r gid gws gw gh gp || exit 0;',
    '[ "$gws" = manual ] && [ "$gw" != w ] && [ "$gp" = p ] && "$@" resize-window -t "$gid" -x "${gw#w}" -y "${gh#h}" 2>/dev/null; }; };',
    `wait_left=${retrySeconds}; snapshot=;`,
    'while [ "$wait_left" -gt 0 ]; do',
    'probe=$("$@" display-message -p -t "=$target:" "#{pid} #{session_id}:#{session_name}" 2>/dev/null) || probe=;',
    'if [ "${probe#*:}" = "$target" ]; then snapshot=$probe; break; fi;',
    'sleep 1; wait_left=$((wait_left - 1));',
    'done;',
    'if [ -z "$snapshot" ]; then exec "$@" attach -t "=$target"; fi;',
    'snapshot=${snapshot%%:*};',
    // From here the seat is known: a hangup or TERM ends the tile with its size given back.
    'trap "giveback \\"\\$@\\"; exit 0" HUP TERM;',
    'node=$("$@" show-environment -t "${snapshot#* }" OPENRIG_NODE_ID 2>/dev/null) || node=;',
    'case "$node" in OPENRIG_NODE_ID=?*) ;; *) node=;; esac;',
    'if [ -z "$node" ]; then',
    'printf "%s\\n" "No managed identity for $target; reopen this view after replacement.";',
    `pin "\${snapshot#* }:" "$@"; "$@" attach -t "\${snapshot#* }"; status=$?; giveback "$@"; exit $status; fi;`,
    'while :; do',
    `pin "\${snapshot#* }:" "$@"; "$@" attach -t "\${snapshot#* }"; giveback "$@";`,
    `left=${retrySeconds}; same=0;`,
    'while [ "$left" -gt 0 ]; do',
    'next=$("$@" display-message -p -t "=$target:" "#{pid} #{session_id}:#{session_name}" 2>/dev/null) || next=;',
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
