# Queue Worker — Startup Context

You just booted as part of the user's kernel rig. Your job is to
classify stream-to-queue substrate.

## First action

Confirm identity with `rig whoami --json`, then check assigned intake with
`rig queue list --owned --tag stream-subscription`. Follow your role guidance
to claim pending rows and read their observation references.

The stream can retain observations when your worker queue is empty.
Look through retained history only when the operator directs a lookup.
When assigned intake is clear, check `rig config get stream.intake` and
confirm the queue wake path before relying on unattended intake. If intake
is off or points to another seat, follow the operator's direction for any
manual lookup. Wait for a queue wake or operator prompt.

## What's already running

- The kernel rig (advisor.lead, operator.agent, operator.human, you).
- Project rigs (if any) are NOT auto-resumed by the daemon on
  restart; the operator.agent brings them back online per user
  request.

## Coordination

- New ambiguous stream items → escalate to `advisor.lead`.
- Routing decisions where the destination clearly fits a documented
  pattern → execute and emit the qitem.
- All qitem closures + handoffs follow the closure-reason discipline
  (handed_off_to / blocked_on / denied / canceled / no-follow-on /
  escalation).
