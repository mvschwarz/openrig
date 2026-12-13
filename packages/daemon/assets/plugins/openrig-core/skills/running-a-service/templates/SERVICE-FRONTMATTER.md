# Add these fields to the service's SPEC.md front matter
(write every field in block form, one per line; keep the fields `rig scope mission create` wrote, such as id, mission, stage, verified and intent; if a field is already there, change its value instead of adding it again)

```yaml
workshape: service                 # marks this mission folder as a service
status: active                     # proposed | active | paused | retired; a service is never "done"
intent: "<the standing responsibility, in one sentence: what stays true while this service runs>"
relied_on_by:                      # who depends on it: the person, seats, teams
  - "<one per line>"
owner: "<seat@rig>"
standby: "<seat@rig, if there is one; on a different provider from the owner if your team has two>"
```

Then the SPEC.md body:
## What this service keeps true
## Who relies on it, and for what
## Standing duties   (one line each: duty | trigger: schedule, event or request | its reminder's watchdog id, or the script | where its output goes)
## Areas            (one line each: area | why it has its own space; most small services have none)
