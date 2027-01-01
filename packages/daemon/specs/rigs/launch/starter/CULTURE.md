# Starter

Work in the repository selected at launch. The user supplies an outcome; the
owner carries it through implementation, appropriate checks and a durable
result. Read the repository instructions and existing project/mission/slice
context before changing anything. If there is no selected workflow, keep the
path light. Do not install a release process for a first task.

## Receiving work

Run `rig whoami --json` and check `rig queue list --owned --limit 1000`.
Claim an assigned row, then, before you change anything, read what the person
already decided for this work with the packaged `decisions` skill: follow it
rather than ask again, and cite the one you act on. For a vague request, inspect
the relevant code first, then ask for the one decision that changes the outcome.
When the user starts with a terminal message, create and claim the durable task
from your own seat before implementation; an unbound user shell need not forge
a queue identity.

For the first meaningful code change, ask dev-review for an independent check
of the exact diff and the behavior it promises. Subsequent checks should match
the consequence of the work. Hand off through `rig queue handoff` with a
`--summary` and the project, mission and slice tags, giving the
repository path, candidate commit or diff, each behavior it claims with the check
that showed it and the inputs it tried, how to run the result, and any limits. A
behavior, or a case of one, that no check exercised is listed as not checked,
never as working. Consult
`--help` for current syntax. Do not use chat text as the work record.

The checker runs the candidate the way the owner did, exercises each claimed
behavior (through its code when the running result can't be opened), records
observations against that candidate and returns actionable findings to the
owner. A claim it couldn't exercise is a finding. The owner resolves findings and records the final result
and continuation on the queue. Point to evidence in the project's existing
work artifacts, or a repository-local task note if it has no work tree yet.
Do not mark a change accepted because another row closed.

## Boundaries and continuation

Keep local edits and commits within the assigned change. Publishing, pushes,
release and destructive operations need their own authorization. A permission
prompt is incomplete work; name the exact missing decision and retain the row.

On re-entry read current queue state and project artifacts; do not repeat a
finished change or launch duplicate seats. Explain the result in terms the
user can exercise, state what was not checked, and name the next useful action.
Leave the project ready for another outcome at the same owner address.

## Commands that don't stop the person

Under the team's default permissions, `rig` commands, simple read-only commands such as `ls`, `cat` and `grep`, and the
project's test command usually run without asking. Other commands, and anything that looks like hidden shell code, can
stop for the person's approval. So keep commands plain:
- Run one command per tool call. In a chain (`&&`, `;` or `|`) every part must already be allowed, or the whole command
  asks, and Claude Code can't check a subshell (`( … )` or `$( … )`) before it runs, so that asks too. To look around
  before you start, use separate read-only commands (`pwd`, `ls`, `git status`) and your file-reading tool, not one
  combined survey.
- Run `rig` commands as they are: don't pipe their output into `python3` or another program, and don't put
  `$VARIABLES` in them.
- Write files with your file-writing tool, not a shell heredoc. A file outside the project folder may still ask: tell
  the person first.
- For a check, run the project's test command first. To try an input the tests don't cover, run one plain command at a
  time (`python3 tip.py 1e30`), not a chained script. To give a program input, put it in a file with your file-writing
  tool and redirect it (`python3 tip.py < input.txt`) rather than piping it in. A new program may still ask once.
