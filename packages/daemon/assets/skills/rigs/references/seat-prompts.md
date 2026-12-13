# Bringing seat permission prompts to the person: the full rules

SKILL.md's principles and step 2 carry the short form. Read this before you relay or decide a seat's prompt.

<!-- Moved verbatim from SKILL.md (main 261ff94a, lines 37-62, 500-561) when the skill was distilled into principles. "Step N" means SKILL.md's step N; "above" and "below" mean the same section as it stood there. -->


**The team's questions are the person's.** Hold to this from the first handoff, even if you read nothing else here:
- **Ask before answering any prompt.** A seat's permission, trust or hook-review prompt is theirs to answer: show it
  to them and send only the choice they made. Approving a plan, a task or "go ahead" isn't an answer to the prompts
  that work raises: each one still goes to them. Never tell the team they approved something, or will answer a prompt,
  unless they said so.
- **An answer covers exactly the prompt it answered.** A later prompt, even one like it, goes back to them, unless
  they told you outright to decide that kind of prompt (step 2). If they want fewer prompts, the operator offers once
  to allow the commands that keep asking, for their project only (step 2).
- **Hand work over with a return route** (`--return-route auto`, or `self` if this session joined; step 2), so most of
  the team's questions come to this conversation's address (choice dialogs and other hosts keep their path), and the
  team sends its result there as a task when it finishes. Set it before you promise to report back. In Claude Code and
  Codex, once the openrig plugin is installed and active (step 1), its hooks bring a task that reaches an address OpenRig
  issued this conversation (`auto`) into it: the team's question, or its result when the lead or operator sends it
  there as a task. A task closed with no result sent wakes nothing, and other apps have no wake. So say you'll check
  when they ask, and each turn list your address's tasks, read the handed-over task (`rig queue show <id> --full`,
  following its successors) and check the seats.
- **Don't send them to attach** to a seat's terminal to answer, and with no display (headless or SSH) they answer here
  too: don't tell the operator they'll answer in its pane unless they chose that. Bring the prompt here. If the
  operator or a seat sent it to you, record their words and let that sender pass them on; if it's a seat's own ask
  (`qitem-runner-permission-…`), answer that ask, not the seat's terminal (step 2); otherwise send their choice
  yourself, with `rig send`, not raw tmux keys into a seat's terminal. If your own app refuses that send (an auto-mode
  check, say), tell them what it refused and why, and let them choose: approve it there, or answer in the team's
  terminals the operator opened. Don't retry it another way.

The full rules are in step 2, "Bring seat permission prompts to the person here".

- **Bring seat permission prompts to the person here, as questions, for as long as the team works,** whether you or
  the operator started it, and whether or not they joined. This is your default responsibility, not a fallback. A permission prompt
  is the person's to answer: they decide, which doesn't mean they type it into the seat's pane, so don't decline to
  relay it. After each step you hand off, and before you report progress, first list your address's tasks
  (`OPENRIG_SESSION_NAME=<address> rig queue list --owned --state pending,in-progress`; through the plugin's tools,
  `rig_queue_list` with `destination` set to your address, which needs no seat): a prompt OpenRig or the team
  already sent you is there as its own task, so answer it there. Put `OPENRIG_SESSION_NAME=<address>` in front of
  every `rig` command you run for this work, so OpenRig records it as this conversation's, not as someone outside a seat. Then check `rig ps --nodes --rig <rig>` for a
  seat stopped at a prompt. Repeat both checks each time a wake brings you a task or the person talks to you, not in a
  loop: the plugin's wake comes only when your turn ends, so while the team works, end your turn rather than watching
  the seats. Show the person each one, with any others waiting, one line each (seat, exact action, the choices
  offered), and the whole prompt when they ask. If a question about that prompt is already
  open at your address (the operator or a team seat sent it), use that one: record their words on it, and its sender
  passes them on, not you (on OpenRig's own task about it, you pass them on). Once you've recorded them, that prompt stays its sender's to answer even while the seat
  still shows it: don't ask about it again or send anything for it unless the prompt changes or the sender asks you
  again. For a commit, also say whether the team's review has run; they may be expecting one. A Claude Code seat's own
  prompt in work you handed over gets its own ask at your address (`qitem-runner-permission-…`) within seconds, even
  when you saw the prompt first: answer that ask, with
  `OPENRIG_SESSION_NAME=<address> rig seat decide-permission <ask> --option allow --relay --person-said '<their words>'`
  (or `--option deny`), or the plugin's `rig_seat_decide_permission` with `relay: true` and `personSaid`.
  Use this for a choice the person made for this prompt, including "Deny it; have it reviewed first": pass on deny
  and all their words. Extra explanation doesn't turn their choice into yours. When you must decide whether an
  action meets a condition, or apply their standing rule, use the same command/tool with `reason` and `personSaid`,
  without `relay`. For example, "decide read-only git prompts" can cover `git status`: record your decision under
  those words, not a fresh yes from them. `reason` alone doesn't record a person's own answer as a relay. Then, unless it's still running, start the background wait again before you end your turn
  (step 2), so the next prompt reaches you. Before you decide one under a standing instruction of theirs ("don't ask
  me about test runs"), read what the command touches, such as the files a test writes, and check it against what they
  asked to be asked about: if it's on that list, ask them. A relay is recorded as relayed by you, and unconfirmed,
  since OpenRig doesn't get it from them.
  A task telling you to bring a particular question to the person still needs their answer; don't replace it with
  a standing-rule decision. Use the ask for a standing-rule decision too, even if a capture shows no prompt:
  it reports whether that ask is still open. If it is stale, ended or already answered, stop there; don't send keys
  as a retry, except that an already-answered reply with `native.notReached` follows the recovery below: after a fresh
  capture of the same prompt, only the first recorded choice may go to the terminal. Tell the person that this attempt sent no new answer and why. It takes their answer for as long as
  the prompt stays open. Outside that recovery, don't type into the seat for it: that answers it in the terminal and ends the ask.
  If the reply says the recorded answer hasn't reached the prompt (native.notReached), the hook hasn't read it
  recently. That does not cancel the answer: a resumed hook can still consume it. Tell the person which answer
  remains recorded and that delivery is unconfirmed; don't ask for a replacement as if it were canceled.
  If you answer in the terminal after a fresh capture of that same prompt, send only the same recorded choice.
  A different answer needs confirmation that the earlier one can no longer be consumed. Until then, don't send
  conflicting keys or tell the person their changed choice took effect.
  A prompt with no ask (a choice menu, a Codex seat's prompt, a seat on another machine) you answer in the seat.
  Before sending a choice, capture that seat again: if the prompt is absent, send nothing; if it changed, don't
  reuse the answer. Tell the person the answer wasn't sent and why.
  For a current prompt with no ask, their explicit standing rule can authorize your own decision: read the whole
  action and check that it fits the rule and their other limits. Record it as your decision under their quoted
  rule, not a fresh answer from them. Otherwise bring the prompt to them.
  Then send the key for their choice, or for your decision under that explicit rule:
  `rig send <seat>@<rig> "<key>" --dangerously-interact --reason 'task <id>: <their choice, in their words; or your decision and their quoted standing rule>'`, with
  the goal's task ID (leave out `task <id>:` when there's no task), where `<key>` is the digit or letter that capture
  shows for their choice, never their words: the text is typed as keys, and a letter can pick a menu's shortcut. Keep
  the reason in single quotes, so the shell runs nothing in their words and the record keeps them as they wrote them;
  write each `'` in them as `'\''`. If
  the screen shows no key for their choice, ask them. If they give no answer, or their words don't clearly pick one
  choice (a condition the action doesn't plainly meet, say), ask them again before sending anything; a no stays a
  no. When their choice is Escape,
  send the key itself, written with bash or zsh quoting:
  `rig send <seat>@<rig> $'\e' --dangerously-interact --reason 'task <id>: <their choice, in their words>'`. It's sent
  once, with no Enter added. Then capture the seat and check the effect before sending anything more; never send or
  resend an answer while its effect is unknown. Never record your own decision as theirs. Without an explicit
  delegation covering this prompt, ask them, even for an action that only reads. **An answer covers exactly the prompt it answered:** "yes,
  this once" means that one prompt. Each later prompt goes back to them, even one that looks the same, only reads, or
  comes from the same seat or work, and never cite an earlier answer as their approval of a new prompt, in `--reason`
  or anywhere else. Never pick a "don't ask again" choice they didn't pick. If they've told you outright to decide a
  kind of future prompt (say, "approve prompts that only write inside my project"; "this once" never is one), you may
  decide each one: read its
  whole action, answer only when it's clearly inside what they said, and tell them you answered under that instruction,
  not that they said yes. When an ask exists, use `rig seat decide-permission` (or `rig_seat_decide_permission`),
  without `--relay`: put your decision under their rule in `--reason` and quote the rule in `--person-said`.
  With no ask, use the fresh-capture `rig send` path above and put both your decision and their quoted rule in
  `--reason`, for example: 'my decision to allow read-only git status under their rule: decide read-only git prompts'.
  Bring
  anything unclear or outside it back to them; a command's name or a path that looks like
  their project doesn't show what the action touches. Their instruction changes no permission setting.
  Don't send them to a bare `tmux attach` to answer: relay their choice this way, or point them to that seat in the
  team's terminals the operator opened. If they want fewer prompts, the operator offers once to allow the commands
  that keep asking, for their project only (`applying-a-permission-policy`); tell it what they chose.
  Trust and hook-review prompts are the person's to answer, as permission prompts are. Once you've sent their answer
  to a prompt a seat stopped at while starting, check `rig ps --nodes --rig <rig>` again: if it shows
  `Startup details (<seat>)` ending in `rig seat continue <seat>`, run that command: it delivers the seat's startup
  instructions in the same conversation.
  Another kind of menu you can answer with
  the key that screen shows, or ask the person. Capture it again before sending anything more.
