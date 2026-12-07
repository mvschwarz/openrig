# Roadmap

These are things we'd welcome help with. Most came from the community, and most are small enough for one pull request.
This isn't a schedule or a promise: we release often, and an item ships when a good change for it lands.

To see what's being worked on, by release and theme, open the [OpenRig roadmap board](https://github.com/users/mvschwarz/projects/1).
Issues labelled `good first issue` are also listed on the [contribute page](https://github.com/mvschwarz/openrig/contribute).

## Released in 0.7.30

[0.7.30 is published](https://github.com/mvschwarz/openrig/releases/tag/v0.7.30): OpenRig 0.7.30 is a patch for people who run a team of coding agents. `rig launch <rig> <seat>` for one seat in a pod now follows the conversation the seat is in now. A fresh launch and a handover also take a restore snapshot, so when that snapshot is taken, a seat in a pod stopped and launched again soon after comes back in its latest conversation; a whole-rig restore or a launch with `--snapshot-id` can still resume the older one (see Known issues). Stopping the daemon with a terminal view open now finishes cleanly, and a daemon start interrupted before a reboot no longer blocks the next one. You can also enroll one OpenRig in several of an account's networks, and a program connected to this daemon can reach a seat's terminal on a paired machine. Known issues says what can still fall short. Behaviour that changed and Known issues matter most to an agent on an install that was just upgraded to 0.7.30. See its release notes for what shipped, known limits, upgrade instructions and contributor credits.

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
