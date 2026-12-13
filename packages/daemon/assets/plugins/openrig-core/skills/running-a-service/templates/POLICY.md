# Policy — <service>

How this service's work flows. Keep it short: a sentence or a small table per part.

## 1. Routing
Which area takes which kind of item, and who owns each area (or "the service owner" for all of it).

## 2. Default owner
Who takes anything no route covers. Usually the service owner.

## 3. Kinds and response times
Expectations the owner meets as items arrive; they aren't scheduled jobs. (Scheduled standing duties live in SPEC.md, each with its
watchdog. The daemon's stuck-row sweep catches items nobody picks up.)

| Kind | Example | Picked up within | Finished within |
|---|---|---|---|
| request | "please do X" | | |
| incident | something broke | | |
| change | we're changing something running | | |
| problem | find the root of repeats | | |

## 4. Done and told
What closes each kind, and who is told: the requester; across hosts, a return row.

## 5. Standing duties
They live in SPEC.md (and each area's SPEC.md). Name any that are paused or owned elsewhere.

## 6. Learning loop
A repeat becomes a script or runbook. Real improvement becomes a mission in this project. A hurried change gets a REGISTER.md entry.
