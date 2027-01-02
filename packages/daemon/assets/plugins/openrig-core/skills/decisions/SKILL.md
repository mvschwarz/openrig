---
name: decisions
description: Use whenever you pick up, claim or are handed a queue row (including a "Queue handoff" message), before you choose a tool, library, database, design or scope for that work, and before you ask a person to decide anything. It lists the decisions people already made for your work and your area, so you follow them instead of asking again, and shows how to cite the one you act on.
---

# Decisions you can point to

When a person decides something by answering an agent's question in Studio's Needs you, Studio can record it as a **decision**:
- the question and the decision in one line;
- a short reason;
- who decided and when;
- where it came from.

Decisions live in OpenRig's stream, tagged `decision`, and Studio's Work › Decisions lists them. They are the person's own decisions,
not advice and not another agent's idea.

**Run each command as one plain command,** with the skill's folder by its absolute path. Never `cd` first, and never a pipe or a shell
redirect: a coding agent's own permission check stops for those, and you'd wait on a person for a read.

## Before you act, and before you ask

Run:

```bash
node <this skill's folder>/scripts/decisions.mjs
```

For each of your in-progress rows it prints:
- **Decided for this work:** decisions made on this row or on the rows it was handed on from, or cited on any of them, one-time ones
  included. "Publish the v0.4 notes" authorizes that publish; it is not permission for a later release.
- **Standing for this area:** decisions the person marked to keep following ("Agents follow this from now on"), for your project,
  mission or slice (or your rig). On a row a network sent you, that network's own decisions are listed too: its people made them
  in their chats, for the work the network sends.

Then **Answers to your own asks**: decisions answering a question you asked that no row of yours lists yet. When one answers the
question you held a row for, cite it on that row (below): it's then that work's decision, and it stays with the work when the row is
handed on to someone else.

If anything couldn't be read in full (more records than one read takes, a row list at its limit, a handoff history cut short), the
list starts with **Incomplete** and says what's missing. Don't read a missing decision as "nothing was decided": check Studio's Work ›
Decisions, or ask.

Each line is `id · title · decided by <name>, <when>`. Read one in full with `node <this skill's folder>/scripts/decisions.mjs show <id>`.
Add `--json` to either for machine output.

**Follow them, and don't ask again** what a listed decision already settles. If your situation is genuinely different from what was
decided, say why in your question and name the decision you're asking to change. With no decisions recorded yet, the lists say
"none": carry on as you would.

## When you act on one, cite it

1. Say so in your own words, with the exact title, in your note or reply on the row: "Switched the importer tests to SQLite, per
   Importer database: SQLite." The person reads it there, on the work.
2. Record it against the queue row you're working: `node <this skill's folder>/scripts/decisions.mjs cite <id> <your row>` (this is
   `rig stream act <id> --work <row>`). Your page in Studio's Agents counts it ("cited 2 times"), and when the person changes or retires the
   decision, the row you cited it on is told.

Citing is how the person sees, in Studio, where each decision is used. It's also how you are told when the decision changes.

## When a decision changes or is retired

The person can change or retire any decision. For each of your open rows that cited it, you get a queue row from that person,
"Decision changed: <new title>" or "Decision retired: <title>", saying what it says now and which of your rows cited it. Check what
you did on that row against it, follow the new version from then on (cite the new id), say on that row what you changed, then close
the notice. A changed decision's old id no longer applies.

`cite` cites only a decision still in force: for a changed one it names the new id to read instead. When it can't confirm the
decision's status (the decisions couldn't all be read), it cites it anyway and says so; check it with `show` later. A notice can still miss you,
say if the person changed the decision just as you cited it, or the notice couldn't be delivered. So before you act on a decision
again later, run the list or `show` it: a changed decision says what replaced it.

A change can also move where a decision applies. If the notice says it "now applies only to <somewhere>, which doesn't include this
row's work", it settles nothing on that row any more: don't cite it there. If the row still needs the choice, ask the person (see
below) instead of carrying the old answer on. `show <id>` says where a Standing decision applies.

## Asking for a decision that should become one

Ask the person through the queue, never with your terminal's own question prompt: only a queue ask reaches them (in Studio it's
Needs you), and only their answer there becomes a decision. `rig gateway human list` names the people (`<id>@external`); then

```
rig queue create --destination <person>@external --human-intent decision --tags "project:<p>" \
  --summary "<the question>" --body-file <file with what you need decided, the options, and your recommendation>
```

and keep your own row blocked on that ask until they answer (the `messaging-the-human` skill has the details).

**The ask's tags give the decision its area; the person picks how far a Standing one reaches.** When they keep an answer as Standing,
Studio offers the ask's slice, its mission or its whole project, and starts at the mission. The decision then applies to every agent
whose work is in that part. Tag the ask with the project, mission and slice it really belongs to, so those are the choices the
person sees. If the decision should reach the whole project (a database, a library, a convention), say so in your ask.

You may also propose the record. Add these lines to your ask's body:

```
Decision title: <topic>: <the decision, short>
Standing: yes        (or no, for a one-time decision)
```

The person sees your proposal and can change both.
