# Edge Types Reference

Historical whole-document validation: 2026-10-07, at the 0.6.6 cut `2620dea8` (whole document at `fcaf1f8e`).
The fallback escalation section and deferred-target exceptions below describe #605.
Source of truth: `packages/daemon/src/domain/rigspec-schema.ts`, `packages/daemon/src/domain/rigspec-instantiator.ts`, `packages/daemon/src/domain/queue-owner.ts`, `packages/daemon/src/domain/escalation-owner.ts`

---

## Overview

Edges define relationships between members in a rig topology. They appear in two places:

- **Pod-local edges** — between members in the same pod (use unqualified member IDs)
- **Cross-pod edges** — between members in different pods (use `pod.member` format)

See `docs/reference/rig-spec.md` for the YAML syntax.

## Edge Kinds

Five edge kinds are accepted by both the pod-aware and legacy flat-node validators:

| Kind | Accepted | Has Runtime Behavior | Description |
|------|----------|---------------------|-------------|
| `delegates_to` | yes | **yes — launch order, queue escalation and the rig's representative** | Source delegates work to target |
| `spawned_by` | yes | **yes — affects launch order** | Source was spawned by target |
| `can_observe` | yes | no | Source can observe target's output |
| `collaborates_with` | yes | no | Peer collaboration |
| `escalates_to` | yes | **yes — fallback queue escalation** | Source escalates to target |

## What Edges Actually Do Today

### Launch ordering

Only `delegates_to` and `spawned_by` constrain the order in which nodes are launched:

- **`delegates_to`**: source launches BEFORE target. The delegator must be up before the delegate.
- **`spawned_by`**: target (parent) launches BEFORE source (child). The parent must be up before the child it spawned.

This ordering is enforced in both `PodRigInstantiator` (initial launch) and `RestoreOrchestrator` (restore from snapshot). The code uses topological sort over the dependency graph — if there's a cycle, instantiation fails with `cycle_error` (`instantiate_error` for a legacy flat spec) before the rig is created, and `rig edge add` refuses an edge that would make one (`edge_cycle`). `rig spec validate` reports the same cycle before install or launch runs. A `delegates_to` or `spawned_by` edge from a member to itself counts as a cycle. Restore uses the same sort but has no cycle check of its own.

All other edge kinds (`can_observe`, `collaborates_with`, `escalates_to`) do NOT constrain launch order.

### Queue escalation

`delegates_to` also names a seat's orchestrator for the queue: the source of the `delegates_to` edge into a seat. The
wake ladder escalates an unacknowledged row to that orchestrator, and stuck-row findings and recovery go to it. A
finding about a claimed row goes to the row's owner first, and to the orchestrator when the owner can't act on it
(waiting on input, missing or stopped) or has left the task unanswered for 30 min by default (the greater of 30 min or twice
`queue.wake_retry_interval_seconds`). Claiming the finding alone does not answer the task. A seat
with no incoming `delegates_to` edge has no default orchestrator. A seat with several incoming `delegates_to` edges has
no single orchestrator either: its recovery goes to its declared `escalates_to` destination, or keeps the existing
fallback, and the recovery says the parents were ambiguous. `spawned_by` plays no part here.

`rig doctor` (check `routing_dependencies`) and `rig down` show what still depends on stopped seats, or on the seats
being stopped, using the same resolution:
- seats whose escalation has no single owner (ambiguous, unavailable, self, cycle or unknown), each with a possible
  action;
- top-level seats (no parent, no `escalates_to`);
- escalations, open rows and the receiving agent that lead to a stopped seat.

They report only: nothing is rerouted or repaired. The daemon reads the report in a short-lived child process, over
one read-only snapshot, without waiting on database locks, and stops it after 850 ms. A part that can't be read is
named as not checked rather than read as empty. `rig doctor` shows a partial report with what wasn't checked; `rig down`
shows the report only when it is complete, and otherwise prints nothing extra and stops the rig as usual.

### Ordinary blocker reports

A team using the factory culture can choose lead-first ordinary blocker reports with an explicit outgoing
`escalates_to` edge to a same-rig member ID (a local-node edge) for each seat that should use that preference.
The choice lives in the rig file's existing typed edges, visible to the agent in `rig whoami --json` under `edges`;
there is no separate lead setting or name in guidance. Deferred address targets, including cross-rig targets, are not
projected there and do not select this ordinary-reporting preference. Their automatic recovery behavior below is unchanged.
The shipped factory already has `delegates_to` edges, so a parent alone does not opt a seat in. Without the explicit
choice, today's human-first reporting stays. Direct contact with a person remains available either way.

```yaml
edges:
  - kind: escalates_to
    from: dev.build
    to: orch.lead
```

Keep the task's existing owner and return route. For an opted-in ordinary report, use the existing escalation-owner
precedence: a **single incoming `delegates_to` parent wins**, including a stopped or unbound parent and one that differs
from the `escalates_to` target. Only without a single parent does the valid, single `escalates_to` destination supply
the fallback. Do not infer a lead from a title or pick among ambiguous targets. The operator seat and recovery
operator are different roles; they are not repurposed by this preference.

The agent whose command was refused records its exact command, context and failure on durable work, stops that
operation, reports with the existing queue/handoff and continues unaffected work. The lead coordinates and reaches
the person when a decision is needed. If no lead resolves, keep the existing human reporting path. A real permission
prompt in the agent's harness still stops its turn: this guidance cannot answer it or approve anything. No permission
or automatic recovery routing changes, and the factory values remain upstream rather than in a per-team culture fork.

### Fallback escalation across rigs

A seat with **no declared `delegates_to` parent, or several**, may declare one `escalates_to` destination. The wake ladder and
stuck sweep use it for new recovery rows; they do not move the original obligation or reassign an already-open recovery,
except that an owner's unanswered finding about its claimed row is handed to this route once. A
single stopped or unbound declared parent still takes precedence, preserving the existing parent route and its fallback.

```yaml
edges:
  - kind: escalates_to
    from: work.lead
    to: review-advisor@coord
```

The target is an existing local member using the usual edge syntax, or a canonical seat address: a seat on this
daemon (`pod-member@rig`) or a seat on another host (`pod-member@rig@host`). An address naming this host's own id is
read as the same-daemon address. Named targets are stored without requiring the other rig (or host) to exist and
resolved when needed. A matching
physical session name takes precedence over a derived canonical address. Deferred declarations survive export and
snapshots; they don't constrain launch order or make the rigs depend on each other's lifecycle.

Delivery is one hop. Recovery rows carry `escalation-route:one-hop`, so a destination's own `escalates_to` declaration
does not forward the recovery again. A missing or stopped destination, multiple matches or declarations, self route,
or declared cycle preserves the existing fallback: the wake ladder proceeds to its operator rung; the sweep retains
its existing owner fallback. The recovery body/transition explains the result. Cycle inspection includes stopped
seats and delegation parents; an unresolved downstream endpoint is reported as unknown, never as proof of no cycle.
Queue address admission is unchanged. Synthetic destinations are not supported.

A seat on another host is used only by what can deliver there: today that is the
[idle lead notice](keeping-a-watch.md#telling-a-lead-when-a-seat-sits-idle), which creates its row on that host through
the queue's cross-host create (as `rig queue create --host` does) and can't read that seat's liveness. The wake ladder
and stuck sweep treat a seat on another host as unavailable and keep their existing fallback.

On an existing rig, use `rig edge add <rig> work.lead review-advisor@coord --kind escalates_to` (or
`plan-lead@plan@host-b` for a seat on another host); `--plan` writes nothing.
The receipt's target node ID is null for a deferred address. Remove it with the exact edge ID returned by add.
A rig-local graph omits deferred targets, since those seats are outside that graph; the raw topology and export retain them.

### The rig's representative

A rig's representative is its one `delegates_to` root: the seat that delegates to others and that nothing delegates to. A person's top-level message in the rig's Slack channel goes to it, and `rig edge` reports it. A rig with no such root, or more than one, has no representative, and the message goes to the channel's configured destination instead.

### Graph visualization

Local-node edges are rendered in the UI topology graph; deferred cross-rig targets are omitted. They create visual connections between nodes, helping the operator understand the team structure. Pod-local edges appear within the pod group; cross-pod edges connect across groups.

### Identity projection

Local-node edges appear in `rig whoami --json` output under `edges.outgoing` and `edges.incoming`, with their kind and the connected peer's identity. This lets an agent know its relationship to other members — but the agent interprets this information, it's not enforced by the runtime.

### Attach hint heuristic

The post-command handoff (the "Attach:" line after `rig up` and `rig restore`) doesn't use edges. It names the first
node, in creation order, whose session is running, or else the first node with a session name.

## What Edges Do NOT Do Today

Edges do NOT currently:

- **Route messages** — `rig send` can target any session, regardless of edges (queue escalation and the rig's
  representative, above, are the daemon paths that follow `delegates_to`, and queue escalation also follows a fallback
  `escalates_to`)
- **Enforce delegation** — an agent can communicate with any peer, not just its edge targets
- **Control permissions** — there's no edge-based access control
- **Affect transport** — `rig capture`, `rig broadcast`, etc. work based on session identity, not edge topology

These are aspirational capabilities. The edge vocabulary is intentionally richer than the current runtime behavior so that the topology captures design intent even before the runtime enforces it.

## Design Intent (Why We Have Five Kinds)

The five kinds represent a taxonomy of how agents relate to each other in a working team:

**`delegates_to`** — the most common edge. An orchestrator delegates to an implementer. A lead delegates to a worker. This is the primary workflow direction. When an orchestrator sends a task, it uses `rig send` to the session it `delegates_to`.

**`spawned_by`** — for hierarchical launch relationships. A subagent spawned by a parent process. Less common in current topologies.

**`can_observe`** — the review/oversight relationship. A reviewer observes an implementer's work. The reviewer can `rig capture` and `rig transcript` the implementation session. This edge communicates intent: "I'm watching your output."

**`collaborates_with`** — peer relationships. Two agents working side-by-side at the same level of the hierarchy. Neither delegates to the other.

**`escalates_to`** — the reverse of delegation. When a worker hits a decision it can't make, it escalates to a lead. This is less common in current topologies but represents a real coordination pattern.

## Choosing Edge Kinds

### Common Patterns

**Orchestrator → workers:**
```yaml
edges:
  - kind: delegates_to
    from: orch.lead
    to: dev.impl
```

**Reviewer → implementer:**
```yaml
edges:
  - kind: can_observe
    from: rev.r1
    to: dev.impl
```

**Implementation pair:**
```yaml
edges:
  - kind: delegates_to
    from: impl
    to: qa
```

### When You're Not Sure

If you're unsure which edge kind to use:

1. Does one agent give work to the other? → `delegates_to`
2. Does one agent watch the other's output? → `can_observe`
3. Are they equals working together? → `collaborates_with`
4. Does one report problems up? → `escalates_to`
5. Did one create the other? → `spawned_by`

If none fit, `can_observe` is the safest default — it documents the relationship without implying a workflow direction and doesn't affect launch ordering.

## Validation Rules

1. Edge kinds must be one of: `delegates_to`, `spawned_by`, `can_observe`, `collaborates_with`, `escalates_to`
2. Pod-local edges use unqualified member IDs — both endpoints must exist in the same pod, except a named `escalates_to` target as above.
3. Cross-pod edges use `pod.member` format — both endpoints must resolve to actual members, except a named `escalates_to` target as above.
4. Cross-pod edges must reference different pods (same-pod edges should use the pod-local syntax)
5. Self-edges are not meaningful. The legacy flat-node validator refuses them (`self-edge not allowed`); the pod-aware validator doesn't check them
