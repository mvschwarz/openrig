# Changelog — retiring-and-inheriting-a-seat

The skill carries the current handover practice. This changelog records public
mechanism and wording changes without substituting local experiments for product
verification.

## 2026-12-04 — a handover stops the retiring occupant's watchdog jobs for its own seat

Committing a handover stops the armed watchdog jobs the retiring generation registered to wake this seat. It keeps a
job registered for another seat, a job someone else registered for this seat, a blocked row's current `queue block`
timer and a workflow keepalive, and it stops nothing when the retiring generation is unknown. The boundary step told
the successor to recheck its queue but did not say that the predecessor's recurring wakes for the seat could have
stopped. It now says what is stopped and kept, and how to list the stopped jobs (`rig watchdog list --all --full`;
without `--full` the list stops at 100 records by default) and register again the ones still needed.

## 2026-12-03 — a handover returns the retiring occupant's claims to pending

Committing a handover releases the retiring generation's in-progress rows back to pending, with the transition note
`released: claimant generation retired (seat handover)`. The boundary step told the successor to recheck its queue but
didn't say that rows a packet lists as claimed arrive unclaimed, so a successor trusting the packet saw "lost" claims.
It now says so, that the successor claims again the rows it continues, and that a claim with no generation recorded
isn't released.

## 2026-11-28 — where the boot-time session id lives, and what an unanswered wake means

The skill keeps "capture the harness session id at boot", and says OpenRig's own handle is a
different thing: the resume token on the occupant's session row, recorded as the runtime starts,
which `rig ask --wake <seat>@<rig>@N` resumes and an authorized `rig seat set-resume-token` can
replace. `rig seat history` shows only whether a token is present. The normal session-registration
path writes null to `occupant_tenures.native_session_id_at_boot`, so the skill no longer reads as if
that column held the id. A wake that times out now says so, with the session file's size when it
finds the file. A seat-resolved wake that fails or times out names the seat's own Claude home when
it differs and can be read; a raw-token wake or a failed read gives no note.

## 2026-08-13 — record the wake surface and actionable reach-back instructions

`rig ask --wake`, introduced in CLI 0.5.1, provides explicit bounded consultation
of a retained session. The packet guidance therefore includes the exact resume
handle and questions that only the predecessor can help answer. Check current
`rig ask --help` for runtime selection and timeout options.

A predecessor's answers are testimony; that does not mean its retained history
became unavailable at retirement. Record the history's actual location and known
limits. If the wrapper cannot answer, distinguish missing history, runtime failure,
timeout and context exhaustion; use a supported runtime resume path only when
its prerequisites and the requested authority permit it.

Give the successor triggers for consultation, such as an unexplained tradeoff or
conflicting artifact, instead of requiring a consultation count. This rationale
is not a current end-to-end wake test or proof of successor behavior.
