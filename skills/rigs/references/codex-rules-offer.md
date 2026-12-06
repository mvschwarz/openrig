# Codex: the one six-command offer, once, after OpenRig starts

<!-- Moved verbatim from SKILL.md (main 261ff94a, lines 566-597) when the skill was distilled into principles. "Step N" means SKILL.md's step N; "above" and "below" mean the same section as it stood there. -->

### Codex: one offer, once, after OpenRig starts

**If they ask for fewer prompts in this session, offer the ready operator first.**
Carry their goal, folder, branch and permission choices through step 2's handoff,
then point them to its conversation (the OpenRig window from step 2). Once they
are talking there, stop this installer's repeated queue, capture and status polling. If they prefer to stay
here, keep the individual approvals they chose. The optional rules below take
effect only in the next Codex session, so they cannot remove this session's prompts.

Explain the remaining cost: with network off, Codex's sandbox cannot reach even
the local OpenRig daemon, so queue reads and status checks can need approval too.
The six-command offer below covers coordination; it leaves install, launch,
preview and Git commands under their existing approvals.

First the agent resolves the person's real Codex folder (`CODEX_HOME`, or `~/.codex` when that isn't set) and puts the exact path in the
offer, so the person sees the real file, not a placeholder:

> Codex asks you to approve OpenRig commands. May I let six of them run without asking: `rig ps`, `rig capture`, `rig send`,
> `rig queue`, `rig status` and `rig whoami`, each with whatever follows it? They would run outside Codex's sandbox, in every Codex
> project and session you run on this computer, and `rig send` and `rig queue` can message your agents and change their task records, not
> only read them. I'd add one file, `/home/you/.codex/rules/openrig.rules` (the resolved path). Codex reads it when it starts, so it
> applies from your next Codex session; it won't remove prompts in this one. Keeping individual approvals means even status checks
> and reading an agent's screen may ask each time. You can also talk directly to the operator once it is ready,
> without changing this Codex session's permissions. To undo the rules, ask me to remove the OpenRig rules this added and keep your other rules.

- **No, or no answer:** write nothing and keep their sandbox, network and approval settings. If they decline, honor that choice;
  don't keep offering remembered approval or turn on general network access to avoid the prompts. Offer to continue directly with
  the ready operator, or stay here with individual approvals. If they already chose either route, don't ask again.
- **If they choose the operator:** use the handoff above once, carrying their goal, folder, branch and declined permission choices,
  then point them to its ready conversation. Over headless SSH, use the exact connection/attachment command above. Once they are
  talking to the operator, it follows the team's work and reports the result there; stop this installer's repeated capture/status/queue
  polling. Don't stop, restart or reconfigure either session. If they prefer to stay here, continue relaying with the approvals they chose;
  don't claim those prompts are gone. The rules offer is optional, not a condition of using OpenRig.
- **Yes:** the agent applies it the way OpenRig's existing permission steps already describe (`applying-a-permission-policy`, in the
  installed OpenRig skills): read the existing rules first, keep any stricter rule, change no sandbox or approval setting, and record what
  it added. The file is created only if it doesn't exist; if it does, the agent changes nothing and says what's there. A new file holds
  exactly these two lines:
  ```
  # Added by OpenRig on the person's yes: these six rig command families run without a prompt. Ask to undo, or delete this file if it holds nothing else.
  prefix_rule(pattern = ["rig", ["ps", "capture", "send", "queue", "status", "whoami"]], decision = "allow", justification = "OpenRig coordination commands the person approved once")
  ```
- **Undo** (the same skill's words: "Undo the OpenRig command allowances added by this setup; keep my other rules"): the agent removes
  only the lines it recorded adding, keeps anything else in the file, and deletes the file only if it still holds nothing but those lines.
  It applies from the next Codex session.
