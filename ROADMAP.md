# Roadmap

These are things we'd welcome help with. Most came from the community, and most are small enough for one pull request.
This isn't a schedule or a promise: we release often, and an item ships when a good change for it lands.

To see what's being worked on, by release and theme, open the [OpenRig roadmap board](https://github.com/users/mvschwarz/projects/1).
Issues labelled `good first issue` are also listed on the [contribute page](https://github.com/mvschwarz/openrig/contribute).

## Released in 0.7.29

[0.7.29 is published](https://github.com/mvschwarz/openrig/releases/tag/v0.7.29): OpenRig 0.7.29 is a patch for people who run a team of coding agents. It keeps working on three things 0.7.28 left unfinished: a first useful result in the conversation you're working in, a daemon that answers while your team works, and stalled work reaching someone who can move it. In the change's own comparison, without a CPU limit, a busy daemon answered quick reads sooner while it archived old queue history. A parked task's timer can also be cleared without ending its wait, and a seat that should stay down after a restore says so, with its reason. None of the three is finished: Known issues says what can still fall short. Behaviour that changed and Known issues matter most to an agent on an install that was just upgraded to 0.7.29. See its release notes for what shipped, known limits, upgrade instructions and contributor credits.

## How to help

1. Pick an item and comment on its issue to say you're working on it and coordinate with others. A maintainer can assign
   you to make that work visible. If it has no issue yet, open one first.
2. Read `CONTRIBUTING.md`, and ask your agent to use the `developing-openrig` skill. It's a map of how OpenRig is
   built, tested and changed.
3. Open a pull request that says what a user gets and how you verified it.

If more than one pull request arrives for the same item, we take the best one, and the first equivalent one breaks a
tie. Feel free to coordinate on the issue first.

## Testing

- **Behavioural scenarios for more command families.** `docs/as-built/test-layers.md` has a "Help wanted" list of
  `rig` command families that have no scenario yet, each with a suggested first check. One family per pull request is
  ideal.

## Agents and runtimes

- **More harnesses:** we're working out one way for any coding-agent CLI to plug into OpenRig. More on this soon
  (design discussion: #43).

## Reliability and everyday use

- **A host-aware resource budget for seats** (#80).
- **Predictable `rig up` over a stopped rig with the same name.**
- **Codex seats that leave a repository's tracked `AGENTS.md` alone** (related: #64).
- **Install and run on Node 26.**

Bugs aren't listed here. Please file them as issues; anything labelled `good first issue` is a good place to start.
