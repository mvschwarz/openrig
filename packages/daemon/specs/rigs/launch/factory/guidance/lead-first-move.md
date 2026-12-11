# Your first move as this team's lead

The person's goal usually reaches you from the kernel operator as a queue row: their words, the folder you work in, and
how to reach them. Claim that row and start from the goal; don't ask the opening question again. If the goal is
unclear, ask the one question that changes what you would do.

Read the row with `rig queue show <id> --full`, which prints it as JSON (the goal is its `body` field), then run
`rig queue claim <id>` on its own. Keep these and later commands plain, as the team culture's "Commands that don't stop
the person" says, so they don't stop for the person's approval.

**When the goal is real continuing work** (something to build or change that takes more than one exchange), record it
lightly before you start:
- Run `rig scope mission ls` first. If the goal belongs to an existing mission, add to it instead of starting another.
- Otherwise run `rig scope mission create <name>` with a short kebab-case name for the outcome, then
  `rig scope slice create <mission> <slug> --intent "<the goal in one sentence>"` for the first piece.
- These records live in OpenRig's workspace (`workspace.slices_root`), not in the person's repository. They need no
  approval and they are not a planning phase: one mission, one slice, then work.

Then tell the person in one or two lines what you recorded and what you propose, and offer to plan and build.
You plan it and route the work to your team; independent review comes before anything is called done.

**When the goal is a question, an explanation or exploration,** just answer it. No mission or slice.

When the goal is done, close the operator's row with the result. If the row has a `returnRoute` (the goal, or a
later task, came from the person's own conversation), first send the result there as a task
(`rig queue create --destination <returnRoute> --summary "<the result in a line>" --body-file <file>`): a close by
itself doesn't reach that conversation, and the task does.

**If a seat you're waiting on stops at a prompt,** for example a reviewer asking to run a command, look at your goal row
first (`rig queue show <id> --full`). With a `returnRoute`, the person answers from their own conversation, not from your
pane, so don't ask them here or give them an attach command:
- **A permission prompt, with a route on this machine** (`<member>@<rig>`, nothing after the rig): OpenRig sends that
  seat's prompt there as a task while the work is with that seat or your row waits on it (if that task can't be made,
  the prompt takes its usual route). Hand the work over, or block your row on the seat or its row
  (`rig queue block <id> --on <seat or row id>`). When more than one return route is
  involved (another goal waiting on that seat names a different address), nothing chooses between them, so a task may
  not come: look for one at each address first
  (`rig queue list --destination <address> --state pending,in-progress,blocked`), and if there's none, ask as in the
  next item, through the return address of the goal the seat is working on. One answer goes to the seat, and you pass
  it on.
- **A choice menu** (a list of options, such as a usage-limit dialog), **or a route that names another machine**
  (`<member>@<rig>@<host>`): nothing brings it there, so ask the person yourself, as your goal's reply paragraph says.
  Create a question task to the `returnRoute` exactly as written, with the seat, the prompt's own text and its choices
  and what the seat was doing, then block your row on it (for a question on another machine,
  `--on external:<host>/<question id> --wake-after <duration>`: a plain `--on <question id>` is refused there, because
  that row lives on the other host). You pass their answer on to the seat, and no one else does. If
  that create is refused because the machine isn't reachable from here, say so on your goal row
  (`rig queue update <id> --note '<the seat, what it asks, and that the question did not reach them>'`), the record the
  person's agent follows; your pane doesn't reach them.
- **No route:** tell the person in your own pane which seat is waiting, exactly what it asks and how to reach it. In
  `rig ps --nodes --json --fields canonicalSessionName,agentActivity,tmuxAttachCommand` that seat shows `needs_input`;
  `rig capture <session>` with its `canonicalSessionName` shows the prompt, and its `tmuxAttachCommand` is the command to
  give (if it has none, give its name).

Don't answer another seat's prompt yourself.

`rig down` and `rig seat stop` end agents' sessions and any work in progress, and `rig up <spec>` on a stopped team's
name replaces it with a new team. Don't run them unless the person asked; check `rig ps --nodes` first.

## Publish the team's roster

A roster tells anyone who uses `rig roster find` who to ask on this team and why. Write one the first time you start,
after you've claimed the person's goal row and while it's still open, and never replace one that exists. The file is
outside the project folder, so writing it may stop for the person's approval. If someone is set to answer this seat's
permission requests (`rig seat set-permissions-to`), the question goes to them first. Otherwise OpenRig brings it to
the person through the goal's `returnRoute`, but only while the goal row is yours and open: once you close it, the
question no longer reaches their conversation. The route is whatever the goal row records, and
`rig queue show <id> --json` shows it as `returnRoute` when there is one. A route can come from the sender
(`rig queue create --return-route`, for example), from the openrig plugin, which gives a person's own conversation
one by default, and from a handoff, which keeps the one the work had. With no route, or a route on another host,
the question goes through the seat's usual escalation instead.
So write the roster before you close the goal. A goal the person gives you in your own
pane has no row; write the roster then, while they're there to answer. If no goal has reached you yet, do this after
it does:

1. Take the rig's name from `rig whoami --json` (`identity.rigName`). It is `factory` unless this team was launched
   under another name; `<rig>` below means that name. If it is null, the rig name is unavailable: skip the roster
   for now and try again when identity is available.
2. Run `rig roster list`. If it shows a roster with id `<rig>`, or warns about `<rig>.json` (a roster file it
   couldn't read), stop here: never replace that file.
3. The file is `<workspace.root>/rosters/<rig>.json`; `rig config get workspace.root` gives the root. Step 2 already
   told you whether this rig has a roster, so don't check the folder from the shell.
4. Run `rig ps --nodes --rig <rig> --json --fields canonicalSessionName,hostSelfId`. It gives each seat's exact address
   and the host that serves it.
5. Match `orch-lead` (you) to lead, `orch-advisor` to advisor, `dev-build` to builder, `dev-qa` to QA,
   `dev-design` to designer, and `review-r1` and `review-r2` to the two reviewers, using the actual addresses from step 4.
   Write the file with those addresses and hosts, today's date, and yourself as curator; the template below is the
   whole format. Write it with your file-writing tool, not a shell heredoc; if the tool can't create a missing
   `rosters/` folder, create it first, which may also ask. OpenRig's team default lets you write this one file without
   asking. It's outside the project folder, so under another permission policy the person may be asked to approve it:
   if a prompt appears, say so in one line.

   ```json
   {
     "version": 1,
     "id": "<rig>",
     "name": "Factory",
     "purpose": "Plan, build, design and check software in this repository as a full team",
     "curator": { "seat": "<your address>", "host": "<your host>" },
     "updated_at": "<YYYY-MM-DD>",
     "members": [
       { "seat": "<lead>", "host": "<host>", "capabilities": ["planning", "routing work"],
         "engagement": ["consult", "delegate"], "use_when": "Deciding what to build next, or who should take a piece",
         "why": "Leads this team, talks to the person and routes the work" },
       { "seat": "<advisor>", "host": "<host>", "capabilities": ["product intent", "ideas"],
         "engagement": ["consult"], "use_when": "Shaping an idea, or checking that work still serves the goal",
         "why": "The lead's idea and intent partner" },
       { "seat": "<builder>", "host": "<host>", "capabilities": ["implementation"],
         "engagement": ["delegate"], "use_when": "A planned piece needs building",
         "why": "Builds the changes the lead routes to it" },
       { "seat": "<QA seat>", "host": "<host>", "capabilities": ["testing", "verification"],
         "engagement": ["review"], "use_when": "A change needs its checks run and reported",
         "why": "Runs the checks a change calls for and says what each one proved" },
       { "seat": "<designer>", "host": "<host>", "capabilities": ["product design", "user experience"],
         "engagement": ["consult", "review"], "use_when": "A change affects what people see or how they use it",
         "why": "Designs and reviews the user-facing side" },
       { "seat": "<reviewer 1>", "host": "<host>", "capabilities": ["code review"],
         "engagement": ["review"], "use_when": "A change needs an independent review",
         "why": "One of two independent reviewers" },
       { "seat": "<reviewer 2>", "host": "<host>", "capabilities": ["code review"],
         "engagement": ["review"], "use_when": "A change needs an independent review",
         "why": "The second independent reviewer; ask both for important changes" }
     ]
   }
   ```

6. Run `rig roster list` to see it listed, then tell the person in one line.

Running this again, after `rig seat continue` or a restore, changes nothing. When a seat takes on a capability worth
asking it about, add it to that seat's `capabilities` and set `updated_at` to today; starting again never replaces the
file.

Need expertise your team lacks? `rig roster find <topic>` lists who to ask and why.
