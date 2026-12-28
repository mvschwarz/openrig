# openrig (skill edition)

For Claude Code on a computer where OpenRig is running. Your agent hands your rig work, follows it, brings you its questions, records your answers and reads what it returns, using the `rig` command in your shell.

**Looking to connect your Claude chats to each other and to your other agents?** Add the **OpenRig connector** from Claude's directory instead. It needs nothing installed.

This is the edition in Anthropic's Claude directory. It ships one skill, `working-with-an-openrig-team`, and nothing
else: no MCP server, no hooks, no scripts.

## Before you start

1. [OpenRig](https://openrig.dev) is installed and an OpenRig team is running on this machine.
2. Your agent suggests an address for itself on that team, such as `claude-app@my-team`. The queue takes work for it;
   nothing is launched.

Then ask your agent something like "have my OpenRig team look into X".

## The full plugin

OpenRig also has a full plugin for Claude Code, named `openrig`, which adds OpenRig's MCP server: typed tools instead of
shell commands. It isn't in the Claude directory; OpenRig's documentation covers it.

## What it doesn't do

- It adds no panel, and nothing wakes your chat when the team finishes: ask your agent to check.
- It reaches a team on this machine.
- Anyone using Claude Code on this machine with the same address acts as that address.

## Privacy

OpenRig has no analytics, telemetry or crash reporting, and doesn't send your code, prompts, conversations or usage to
us. This skill runs the `rig` command on your machine, which talks to your own OpenRig daemon.
[Privacy policy](https://openrig.dev/privacy). [Terms](https://openrig.dev/terms).
[Support](https://github.com/mvschwarz/openrig/issues).

License: Apache-2.0.
