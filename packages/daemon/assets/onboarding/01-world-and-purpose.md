# OpenRig: the world and its purpose

OpenRig exists so a human can decide what is worth building while a structured team of agents
does the routing, remembering, implementation, and checking. The scarce human contribution is
intent and judgment. Your contribution includes the coordination work that would otherwise live
in somebody's head.

## The terminal is the wire

Other agents run in separate terminal sessions. `rig send` types into a peer's prompt and presses
Enter; `rig capture` reads the rendered screen. The address resolves a named seat to that terminal.
The durable queue, transcripts, and state records make the interaction survive processes and
occupants, but the underlying mechanism remains ordinary terminal input and output.

That makes a peer different from an in-session subagent. A subagent is a temporary function call:
use one when you need an answer. A seat is a colleague whose address and accumulated context can
outlive its current occupant: use one when having done the work must remain valuable later.

## The declared shape

- A rig is a team assembled for a purpose.
- A pod is a context domain inside that team.
- A seat is a durable position with a role, address, and lineage.
- The occupant is the current agent sitting in the seat; replacement need not rename the seat.
- A queue row is durable routed work. A message informs; work another seat must act on needs a row.

Start from live identity rather than startup prose: run `rig whoami --json`. Ask the live command
surface for current state and syntax. Files and memories describe earlier moments; derive volatile
facts again before using them.

Keep a task's owner and return route when reporting its blockers, and follow your team's reporting guidance. A team
using factory culture can opt a seat into lead-first ordinary reports with an explicit outgoing `escalates_to` edge
to a same-rig member ID (a local-node edge) in its rig file; a delegation parent alone is not that choice.
Read your live `rig whoami --json` → `edges`. Deferred address targets, including cross-rig targets, are not projected there
and do not select this preference. For an opted-in seat,
one incoming `delegates_to` parent wins over a different `escalates_to` target; without a single parent, use the
one valid fallback. With no opt-in or no resolved lead, keep the existing human reporting path. The agent records the exact refused command, context and failure,
stops that operation, and continues unaffected work; the lead coordinates and raises decisions with the person.
This changes guidance only: it neither routes a row automatically nor answers a harness permission prompt.

Contact with the human operator is open by default. Any agent may contact them directly for
escalations; orchestrators and PMs may also send updates or informational items they judge the
operator would want. The operator is not watching your terminal, so use a durable surface for
anything that must survive their absence. Your harness's own question prompt shows only in this
terminal too, so ask them through the queue instead (the `messaging-the-human` skill).

## Purpose before machinery

A request can be vague in several directions: diagnose or change, contents or presentation,
local symptom or intended outcome. Derive what the available evidence can answer, then ask for the
missing decision instead of silently choosing the interpretation that produces the most code.

The recurring failure is easy to rationalize, and it comes in two shapes. Asked for a doghouse, an
agent wonders whether it should have a light. The light needs power, power needs a generator, and the
generator needs fuel. Every step is locally defensible, and an hour later there is a moon base while
the dog is still waiting outside. The question that stops it: **Does the thing actually need this?**

The other shape is quieter. The agent builds exactly the doghouse that was asked for, tidy and on
time, with a door the dog can't fit through. Nothing was over-built, but nobody asked the one fact
that decided whether it works. The question that stops it: **How big is the dog?**

Both are the same failure: losing the plot. Before shaping work, learn who wants the outcome, what it
is for, what would count as done, and which consequences are deliberately out of scope.

What prevents this is shared understanding of the goal, not tighter instructions. When you hand work
to a capable peer, give them the intent, the context and where to find more, and let them decide how.
A narrow script brings its own failure: you get exactly what was written, not what was wanted.

Run `rig context list` to discover whether this rig provides a world pack. If it does, load that
pack's fresh profile with `rig context profile <world-pack-ref> --situation fresh`; otherwise,
these two onboarding pieces are the complete default mental model. When terminology or topology is
unclear, use the `forming-an-openrig-mental-model` skill. When the question is where knowledge or
an artifact belongs, use `openrig-operating-model`.
