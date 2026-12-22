# Token budget reports

```sh
rig usage budget --rig dev --since 2026-12-14T00:00:00Z --until 2026-12-15T00:00:00Z --tokens 500000
rig usage budget --seat worker@dev --since 2026-12-14T00:00:00Z --until 2026-12-15T00:00:00Z --tokens 100000 --json
```

Choose one seat session, rig, queue destination session or queue item ID. Use the rig ID if a name is ambiguous. The allowance is a positive
integer you supply for an explicit period. Capture times include the start and exclude the end. Timestamps must
include a time zone, with up to three fractional second digits.

The report adds input and output token growth within the recorded sample spans. It shows each member's first and
last capture and sample count. Time before the first capture and after the last capture is unmeasured.
The remaining allowance subtracts sampled growth and bottoms out at zero. Missing counters, insufficient sample
spans, counter resets and changes in counter history make the affected member's balance unknown. A rig's
balance is unknown if any member's is unknown, or if the rig has no current members.

A rig report attributes samples by the IDs of its **current** registry members, including members with no
samples. Historical membership changes are unavailable. A rig's rate sums its members' individually measured
rates, which may come from different sample spans. The forecast projects the remaining sampled allowance from
the latest capture, assuming those rates continue. A zero rate has no finite exhaustion time. A reached
allowance is shown explicitly. A projected time at or beyond the period end falls outside the allowance period.

The command reads sampled telemetry from the selected daemon without changing any seats. The allowance is
independent of provider billing and account quota.

## Groups and roles

Filter a rig by its current pod namespace, declared role, or both. Combined filters select the intersection.
An empty selection has an unknown balance.

```sh
rig usage budget --rig dev --pod backend --role reviewer --since 2026-12-14T00:00:00Z --until 2026-12-15T00:00:00Z --tokens 50000
```

## Queues and tasks

```sh
rig usage budget --queue worker@dev --since 2026-12-14T00:00:00Z --until 2026-12-15T00:00:00Z --tokens 100000
rig usage budget --qitem task-42 --since 2026-12-14T00:00:00Z --until 2026-12-15T00:00:00Z --tokens 20000 --json
```

These estimates use seat counters for items currently assigned to the destination. Local live and archived
transitions define uninterrupted in-progress intervals. Imported transitions and work before the last fallback
move are excluded. Only changes between samples inside an interval count. Unrelated seat activity can be
included, and gaps between intervals are unmeasured.

The queue counts overlapping work once. An individual task with a concurrent active item at a sample has an
unknown balance. The rate uses sampled active hours, so neither report predicts a wall-clock exhaustion time.
