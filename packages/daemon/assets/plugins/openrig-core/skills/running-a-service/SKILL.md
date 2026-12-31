---
name: running-a-service
description: Use when a person asks for standing or recurring work rather than a project that ends (a daily digest, a weekly report, keeping something tidy, answering a kind of request as it comes), when setting one up so it shows under its project in Work, or when a queue row belongs to one. The ongoing counterpart of mission-slice-sop.
---

# Running a standing service

OpenRig work comes in two shapes:
- **A mission:** bounded work that ends, split into slices (`mission-slice-sop`).
- **A service:** a standing responsibility someone relies on. Its items finish; the responsibility doesn't.

A mission is to a slice what a service is to an area. A service is what someone asks "is it working?" about: it has its
own intent, people who rely on it, an owner seat and a standby, and its own clocks.

This "service" is unrelated to a rig spec's `services:` (Docker Compose) and to the OpenRig daemon running as a service.

## Where it lives
- **A service is a mission folder** whose `SPEC.md` front matter says `workshape: service`. Its areas, where it needs any, are
  its slices. Write the field: without it, Studio still counts a mission that names an owner or standby, or has a
  runbook or policy beside it, as a service, and anything else as bounded work.
- **It belongs to a project:** a folder with a `project.yaml`. A new one goes at
  `$(rig config get workspace.root)/projects/<project-id>`, Core's default projects root. Studio's Work finds a project at
  the workspace's top, in a folder directly inside it, or in a folder of its `projects/`; it doesn't automatically follow
  a projects root moved with `workspace.projects_root`. The service is `<project>/missions/<service>/`, or under the
  `missions.root` the project's `project.yaml` declares; `rig scope --workspace "$P" mission show <service>` prints its
  `path:`.
- **Its work is queue rows** tagged `project:<project-id>` and `mission:<service>`. Those tags are what Work counts for the
  service and what refocus traces. A row without them isn't counted.
- **Work is Studio's view of it.** Core runs a service on its own: the owner, the runbook, the reminder and the tagged
  rows all work without Studio; only the Work view is missing.

## Set one up
Ask the person first: what the service produces and for whom, which seat should own it, and, for a timed duty, the time
and the time zone they mean ("9 AM where you are: is that Europe/London?"). Then:

1. **The project.** Use the person's existing project when there is one: a `project.yaml` that Work already shows, at
   the workspace's top, in a folder directly inside it, or under its `projects/`. Set `P` to that folder
   (`P=<the folder holding its project.yaml>`); the steps below use it. Only otherwise create one:
   ```bash
   P="$(rig config get workspace.root)/projects/<project-id>"
   mkdir -p "$P"
   ```
   with `$P/project.yaml`, in exactly this shape:
   ```yaml
   schema: openrig.project/v0alpha1
   kind: project
   metadata:
     id: <project-id>
     name: <the name people see>
   ```
   Write it in this block form, with `id` and `name` each on their own line under `metadata:`. With the one-line form
   (`metadata: { id: …, name: … }`), some versions of Work show no project. `name` is the name Studio and Core show.
   Then `$P/SPEC.md`, the project's own intent (Core reads the folder only when this file has valid front matter):
   ```markdown
   ---
   intent: "<what this project is for, in one sentence>"
   ---
   # <Project name>
   ```
   The project id is up to 64 letters, digits, dots, dashes or underscores, starting with a letter or digit. A project
   whose folder sits inside another project's can add a `scope:` block with `idPrefix: <two or three uppercase
   letters>` on its own line, so its mission ids don't repeat the other project's (`OPR` by default).
2. **The service folder,** with the existing tool so it gets proper ids:
   ```bash
   rig scope --workspace "$P" mission create <service> --title "<Service title>" --intent "<what stays true while it runs>"
   ```
3. **Mark it a service:** add the fields in `templates/SERVICE-FRONTMATTER.md` (beside this file) to its `SPEC.md` and write
   its body: what it keeps true, who relies on it, its standing duties, its areas. Keep what `mission create` wrote.
4. **Its runbook:** copy `templates/RUNBOOK.md` beside the `SPEC.md` and write the steps the owner follows on each run,
   with exact commands. Add `POLICY.md` and `REGISTER.md` from `templates/` when the service takes requests or has
   emergency changes; a small timed service doesn't need them.
5. **The owner:** a named seat that's running (`rig ps --nodes`). If the person has no seat for this work, propose one and
   start it once they agree. Write it as `owner:` in the front matter.
6. **Its clock,** for each standing duty on a schedule: see the next section. A duty that depends on a clock needs the
   clock installed, not just written down.
7. **Tag its work.** When you create a row for the service, give it `--tags project:<project-id>,mission:<service>`. When a
   row for it arrives without them, add them: `rig queue tag <id> --add project:<project-id> --add mission:<service>`.
   Tags are added in any state and never removed.

Check it before telling the person it's done: `rig scope --workspace "$P" mission show <service>` reads the folder, and
`rig queue show <row-id>` shows the clock row held with its wake (step 1 below).

## A duty at a time of day (a weekday 9 AM digest)
OpenRig's repeating clock is a `periodic-reminder` watchdog: it repeats every `--interval-seconds`, and its first reminder
comes one interval after you register it. It has no calendar, weekday or time-zone setting, and no start-time option.
So a daily duty at a time of day is built like this:

1. **Start the clock at the time itself.** Work out the minutes from now until the next 9:00 in the person's time zone
   (`TZ=<zone> date`). Arm a one-shot wake for yourself at that moment, on a row you hold:
   ```bash
   rig queue create --destination <your-session> --tags project:<project-id>,mission:<service> \
     --summary "Start <service>'s clock for <duty> at 09:00 <zone>" --body "Register its reminder for <duty>, then close this row."
   rig queue claim <row-id>
   rig queue block <row-id> --on external:<service>-start-time --wake-after <minutes>m \
     --continuation "Unless <service> is retired, register its daily reminder for <duty> now, aimed at the owner its SPEC.md names, checking first for one already (running-a-service, step 2; runbook: <path>/RUNBOOK.md). Then close this row."
   ```
2. **At that wake, register the daily reminder** on the owner seat, once. First read the service's `SPEC.md`: when its
   `status:` is `retired`, register nothing and close the row; otherwise its `owner:` is the seat to aim at. OpenRig
   doesn't stop a second reminder, so look first, for this duty: each duty on a clock has its own reminder (a 9:00
   digest and a 15:00 check are two), and one duty's reminder isn't another's. When the `SPEC.md` records a job id
   beside this duty and `rig watchdog show <id>` says it's active, that's its reminder: register nothing. Otherwise
   (none recorded beside it, or the recorded one is stopped, as after a re-start or a `register` whose result you didn't
   see) list the owner's jobs in full, `rig watchdog list --target <owner-session> --state active --full`, and look for a
   `periodic-reminder` whose message names this duty, as written below (your own `--wake-after` timers show as
   `periodic-reminder` too). If you still can't tell, don't hold the service back: register it, tell the person both
   job ids, and stop the extra one (`rig watchdog stop <id>`). Save `<service>-<duty>-reminder.yaml` in the service
   folder, with the duty's name and time in its message (`<duty>`, such as "the 09:00 digest"):
   ```yaml
   policy: periodic-reminder
   target:
     session: <owner-session>
   message: "<Service title>, <duty>: today's run. Follow <path>/RUNBOOK.md. On Saturday or Sunday in <zone>, skip it."
   ```
   ```bash
   rig watchdog register --spec <path>/<service>-<duty>-reminder.yaml --policy periodic-reminder \
     --target-session <owner-session> --interval-seconds 86400 --registered-by <your-session>
   ```
   The file's `target.session` wins over `--target-session`, so it must name the current owner: when the owner changes,
   change it here before registering, or write a new file.
   Register it yourself, aimed at the owner: a reminder that wakes the seat that registered it stops when that seat is
   replaced (a handover, a fresh launch or a runtime switch). If you are the owner too, check the reminder after your
   seat is replaced, and if it stopped, re-start it with step 1. Write the watchdog id beside this duty in the
   service's `SPEC.md` standing duties. Its first reminder comes 24 hours after you register it, so the first run is
   the next day's 9:00, not today's. When this re-starts a running service's clock (a new owner, a daylight-saving
   change, a drifted time), the old reminder is already stopped, so unless today's run already happened, send it to the
   owner now, or that day is skipped:
   `rig send <owner-session> "<Service title>, <duty>: today's run. Follow <path>/RUNBOOK.md."`. If this wake came
   late (you were busy, or the machine slept), register anyway and tell the person the real daily time, or re-arm
   step 1 for the next 9:00.
3. **The runbook skips weekends.** Its first step is `TZ=<zone> date +%u`: 6 or 7 is Saturday or Sunday, so the owner does
   nothing and stops. The reminder still arrives on those days.

Tell the person plainly what they're getting, including the day of the first real run: "It runs at 9:00 <zone> on
weekdays, starting <day>. On Saturday and Sunday the reminder still comes and the service skips it." And its limits:
- **Daylight-saving time:** the clock counts 24 hours, so after a change it lands an hour early or late. Re-start it at
  9:00 with step 1, after stopping the old one (`rig watchdog stop <id>`) and closing a start row still waiting to fire
  (`rig queue update <row-id> --state done --closure-reason canceled`), or that row registers a reminder at its old time.
- **A machine that's off or asleep at 9:00:** the reminder comes when OpenRig runs again, and later ones keep that new time.
  When the owner finds the time has drifted, it tells the operator, who stops the drifted reminder
  (`rig watchdog stop <id>`) and re-starts the clock with step 1, aimed at the owner. The owner doesn't re-register its
  own reminder.

More on reminders: the reference page `keeping-a-watch.md`, "Recurring reminders for agents", in the installed OpenRig
package's `daemon/docs/reference/` folder.

## What Studio's Work shows today
Work lists the service under its project, with its open items, what's stuck and what needs the person. The service's page also
shows its schedule: each standing duty, how often it comes, when its next reminder is due and whether it's on schedule, late or
stopped, then how much the service handled in the last day and how much waits on the person. Work reads that from the reminder
whose watchdog id is written in the duty's line under `## Standing duties` in the service's `SPEC.md` (the clock's steps above say to write it there), so a duty
whose line doesn't name its reminder shows no clock. Write the id on the duty's own line, for example
`- Daily backup check, 9:00 <zone> on weekdays (watchdog 01J…)`, and change it whenever you re-start the clock.
Work shows when the next reminder comes, which is when the run is due; the weekday skip lives in the runbook, so on a weekend
the reminder still shows as due. It shows the clocks of the first 12 standing duties and counts the rest; for any duty,
`rig watchdog show <id>` gives its reminder.

OpenRig's built-in web UI (not Studio) fills a mission's Queue tab from its slices, so a service with no areas shows
"NO QITEMS" there even when rows tagged to it are open. Don't read that as no open work:
`rig queue list -A --mission <service> --tag project:<project-id>` lists them.

## Run it
- **Intake:** claim a row that's the service's; hand one that isn't to its owner with one line. The receiver tags (see set-up step 7).
- **Own it to the end:** do it, or block it on a real dependency with a wake. A decision that belongs to the person (their
  money, data or accounts) is a real dependency: ask once, block on it with a wake, carry on with the rest.
- **Resolve:** close with a reason and one line the requester can read. Across hosts, return a row.
- **Learn:** a repeat becomes a runbook step or a script; a real improvement becomes a mission in the same project; a
  hurried change gets a `REGISTER.md` entry with how to undo it.
- **Messages carry a decision or a needed action,** not status. Status lives on the row.

## Hand over or retire
- **A standby** is silent while the owner works. It takes over only when the owner is out, with one line in the service's
  `NOTES.md` ("took over <what> because <why>"), and one when it hands back.
- **A new owner:** the old owner writes the handover in `NOTES.md` (duties, open rows, what it does unasked); the new owner
  takes over in one step (the `owner:` field changes, the old owner stops). The operator moves the clock, keeping its
  time of day: stop the old reminder and close a start row still waiting to fire (`rig queue update <row-id> --state done
  --closure-reason canceled`), then re-start it with steps 1 and 2 of "A duty at a time of day", so it registers at 9:00
  aimed at the new owner (change `target.session` in `<service>-<duty>-reminder.yaml` first). If today's 9:00 has passed
  and today's run didn't happen, the new owner does it now: the re-started clock covers the days after.
- **Retire:** stop its reminders, close a clock row still waiting to start one
  (`rig queue update <row-id> --state done --closure-reason canceled`, which stops its wake too), set `status: retired`,
  keep the folder.

Not a ticket desk and not a ceremony: match rigor to stakes, and where a template doesn't fit, use judgment and write down why in `NOTES.md`.
