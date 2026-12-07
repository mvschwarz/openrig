# Recover a Claude seat after a server error

This opt-in recipe gives a configured Claude Code seat one conditional wake after an accepted `StopFailure/server_error`. The wake asks it to continue its existing work. The assigned recovery owner checks what the work actually produced and chooses whether a restart is warranted. Usage limits and authentication or billing errors stay with the daemon's existing paths. [Claude Code StopFailure reference](https://code.claude.com/docs/en/hooks#stopfailure)

## Try it in one rig

Use a private daemon and a lab rig with its own state and tmux server. The daemon must include the activity condition on [conditional terminal input](../daemon-http-clients.md#conditional-terminal-input). Run the example with the Node.js version required by OpenRig.

1. Copy [the configuration](config.example.json) for the lab. Set the daemon's loopback origin and actual rig ID. Use your authorized sender seat and map each enrolled Claude seat's full session name and logical ID to its recovery owner. If the daemon requires a bearer, set `bearerFile` to its existing token file. Keep the token out of the configuration and its output.
2. Create a private directory for the checkpoint, and give this daemon event log a unique `eventLogId`. Use `startAfter: 0` for an empty lab log. On an existing log, start after the last event you inspected. Keep one process and one checkpoint per log and rig. The script takes a local file lock.
3. Start in observation mode with `wake: false`. The script reads the event log and writes its cursor. It records no queue items and types no input. Once the actual seat and owner are confirmed, set `wake: true` for new events. The sender must have permission to route queue rows to that owner.
4. Confirm the enrolled seat uses typed input and its [draft-aware typing guard](../seat-delivery.md) is active. The recipe checks those settings, a readable empty composer, a live Claude session, and the same accepted failed turn before requesting input. It uses the daemon's existing identity and input checks at the terminal.

~~~sh
node recovery.mjs /path/to/lab-recovery.json
~~~

After a disconnected stream, run the same command with the same checkpoint. The recipe reconnects using `Last-Event-ID`. If the daemon database is replaced or restored to an older point, verify which event log is running and choose a new `eventLogId` and checkpoint before enabling wakes. If a hard stop leaves a lock file, confirm the old worker is gone before removing that lock.

## Read the outcome

Each eligible failure has an exact queue ID derived from the log, rig, node, occupant and event sequence. The recipe reads that row and its transitions before accepting a replay. It uses the same ID for the terminal receipt. A queue create whose reply was lost is reconciled by that ID, and the client leaves the wake for inspection. A newer known event that arrives before the paste makes that wake obsolete. A newer failure has its own row. After any possible input, subsequent failures in that occupant generation go to the recovery owner without another automatic wake.

When the daemon confirms the seat is missing, the recipe advances the checkpoint without sending input. A transient or malformed node-detail reply leaves the event available for replay. If the second node-detail read fails after the queue row was created, replay finds the row and skips the wake. The row was created without a nudge, and no note records that skipped wake. Inspect the row and notify its recovery owner. Restarting the listener only resumes event processing.

If the send reply is lost, the recipe keeps the wake unconfirmed and leaves the input receipt for the recovery owner to read. It releases the wake for a newer failure only when the send reply confirms supersession before any input.

- A reported prompt submission shows Claude took the wake. A later accepted `Stop` can be recorded on the row. Verify the original artifact, check, or other promised outcome before closing it.
- A held send or a paste with unconfirmed submission stays available for inspection. Read the exact receipt with `rig seat held-messages <seat> --id <queue-id> --json` and inspect the current composer before deciding what to do. A missing receipt leaves the outcome unconfirmed.
- A restart is an operator decision. Inspect the named conversation and newest accepted activity, then use `rig seat restart <seat> --keep-conversation --plan` to see what a restart would do. The restart plan binds the process and conversation. A newer turn in that same conversation can still make a restart inappropriate. The wake's activity check covers hooks the daemon accepted before its last input check.

## Verify the lab

Give the Claude seat one harmless task that produces a known artifact. Record its conversation and occupant, then observe a `server_error` and verify the eventual artifact in that conversation. Exercise a repeat failure after closing the first row, replay after a lost queue reply, a former occupant's delayed event, a newer completed turn, a deliberately stopped seat and an unmapped seat. Compare the exact queue IDs and the actual paste, Enter and restart counts. The isolated daemon tests simulate the Claude hooks and terminal effects. An authenticated Claude run independently checks that the provider hooks and original work behave as expected.
