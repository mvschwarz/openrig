#!/usr/bin/env bash
# Preview fixtures: invented items for Home / Needs you / Work on a TEST daemon ONLY (a test machine).
# Never run on your own primary machine or against any real daemon: it creates queue items. Every item is labelled [fixture] in its body.
# Usage: STUDIO_FIXTURE_OK=1 seed.sh --person <entityId>@external --lead <member@rig> --agent <member@rig> --data <studio-ui data dir> --briefings <dir>
set -euo pipefail
[ "${STUDIO_FIXTURE_OK:-}" = "1" ] || { echo "refused: set STUDIO_FIXTURE_OK=1 on a TEST machine only"; exit 2; }
case "$(hostname)" in station-b*|*Station-B*) echo "refused: this looks like a primary machine (station-b)"; exit 2;; esac
PERSON= LEAD= AGENT= DATA= BRIEF=
while [ $# -gt 0 ]; do case "$1" in --person) PERSON=$2;; --lead) LEAD=$2;; --agent) AGENT=$2;; --data) DATA=$2;; --briefings) BRIEF=$2;; *) echo "unknown $1"; exit 2;; esac; shift 2; done
[ -n "$PERSON" ] && [ -n "$LEAD" ] && [ -n "$AGENT" ] && [ -n "$DATA" ] && [ -n "$BRIEF" ] || { echo "usage: see the header"; exit 2; }
HERE=$(cd "$(dirname "$0")" && pwd)
id() { sed -n 's/.*created \(qitem-[A-Za-z0-9-]*\).*/\1/p' | head -1; }
mk() { # mk <dest> <source> <summary> <tags> [extra args...]
  local d=$1 s=$2 sum=$3 tags=$4; shift 4
  rig queue create --destination "$d" --source "$s" --summary "$sum" --body "[fixture] $sum. Invented for the Studio preview; not real work." --tags "$tags" "$@" | id
}
q() { printf '%s' "$1" > "$HERE/.q.json"; echo "$HERE/.q.json"; }
A1=$(mk "$PERSON" "$AGENT" "Approve the checkout flow for Preview" "workstream:launch,project:northwind,mission:billing,slice:checkout-stripe,ref:NWX-0142" \
  --human-questions-file "$(q '[{"id":"q1","question":"Approve the checkout flow for Preview?","options":[{"id":"approve","label":"Approve for Preview","recommended":true},{"id":"changes","label":"Ask for changes"}]}]')")
A2=$(mk "$PERSON" "$LEAD" "Pro card: per seat or per workspace?" "workstream:launch,project:northwind,mission:billing,slice:pro-card-copy,ref:NWX-0131" \
  --human-questions-file "$(q '[{"id":"q1","question":"Which wording?","options":[{"id":"seat","label":"Per seat","recommended":true},{"id":"ws","label":"Per workspace"}]}]')")
A3=$(mk "$PERSON" "$AGENT" "Send the Safari fix to production now?" "workstream:reliability,project:northwind,mission:reliability,slice:safari-upload,ref:REL-0058" \
  --human-questions-file "$(q '[{"id":"q1","question":"Ship it now?","options":[{"id":"ship","label":"Ship it","recommended":true},{"id":"wait","label":"Wait for Monday'"'"'s release"}]}]')")
A4=$(mk "$PERSON" "$LEAD" "Offer Sam's team a discount?" "project:northwind")
B1=$(mk "$AGENT" "$LEAD" "Put checkout on Preview" "workstream:launch,project:northwind,mission:billing,slice:checkout-stripe")
rig queue block "$B1" --on "$A1" >/dev/null
B2=$(mk "$AGENT" "$LEAD" "Put the Pro price on the pricing page" "workstream:launch,project:northwind,mission:billing,slice:pro-card-copy")
rig queue block "$B2" --on "$A2" >/dev/null
mk "$AGENT" "$LEAD" "Draft onboarding email 3 of 3" "workstream:launch,project:northwind,mission:onboarding,slice:welcome-emails" >/dev/null
mk "$LEAD" "$PERSON" "Why did sign-up emails bounce yesterday?" "workstream:reliability,project:northwind" >/dev/null
rm -f "$HERE/.q.json"
# Studio's own records: the workstream registry (names, codes, coordinators). Only if none exists yet.
mkdir -p "$DATA"
[ -e "$DATA/workstreams.json" ] || cat > "$DATA/workstreams.json" <<J
{"schema":"openrig.studio-workstreams.v1","fixture":true,"streams":[
 {"id":"launch","name":"Launch Northwind Pro","code":"NWX","coordinator":"$LEAD","createdAt":"2026-11-15T00:00:00Z"},
 {"id":"reliability","name":"Reliability","code":"REL","coordinator":"$AGENT","createdAt":"2026-11-15T00:00:00Z"},
 {"id":"admin","name":"Admin and legal","code":"ADM","coordinator":"$AGENT","createdAt":"2026-11-15T00:00:00Z"}]}
J
# A SAMPLE edition (fixture: true; Home labels it "Sample briefing"), dated today, mentioning the items above.
mkdir -p "$BRIEF"; TODAY=$(date -u +%Y-%m-%d); NOW=$(date -u +%Y-%m-%dT%H:%MZ)
sed -e "s/@@DATE@@/$TODAY/g" -e "s/@@NOW@@/$NOW/g" -e "s/@@LEAD@@/$LEAD/g" -e "s/@@AGENT@@/$AGENT/g" -e "s/@@A1@@/$A1/g" -e "s/@@A2@@/$A2/g" -e "s/@@A3@@/$A3/g" \
  "$HERE/edition.template.json" > "$BRIEF/$TODAY-r1.json"
echo "seeded: asks $A1 $A2 $A3 $A4; blocked $B1 $B2; edition $BRIEF/$TODAY-r1.json"
