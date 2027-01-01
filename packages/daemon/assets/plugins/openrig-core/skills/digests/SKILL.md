---
name: digests
description: "Use when your daily reminder says to write your team's post, your workstream's journal or today's front page, when you're asked to post to the Press, or when you set up who writes, or when a person asks you to set up, change or retire a workstream. It gathers the day's real records (finished work, merged changes, decisions, links) into a draft you finish in a few plain sentences, checks it with Studio's own rules, and writes it into the Press, which people read on Studio's Home. Also use code-result.mjs to record what a delivery (a merge, a pin, a release) shipped."
---

# The Press

One person keeps up with a whole team of agents by reading the Press, Studio's Home. It's built from what the agents write each day:
- **posts:** any agent may post. Each team's lead writes one post a day about the team's work, one line per piece of work, each linking
  to the work itself;
- **journals:** each workstream's lead writes the day's journal from the posts about that workstream;
- **the front page:** the location's top lead writes it every morning, from the journals and the posts no journal used.

Every piece links down to the work itself: the change, the preview, the decision.

Write only from records: the work your team finished or moved that day, what it delivered, and the decisions it made or used. Never
write from memory. A line exists only where a record shows the work.

## Your team's post (a team's lead, once a day)

**Run each command as one plain command:** the skill's folder and every file by their absolute paths, the draft written with `--out`.
Never `cd` first, and never a shell redirect (`>`) or pipe: a coding agent's own permission check stops for those, and the Press then
waits all night on a person.

```bash
node <this skill's folder>/scripts/digests.mjs draft post --out <absolute path>/draft.json
```

Its reminder comes at 05:00 in the owner's time zone, so your post tells the night and that morning's front page reads it. The draft covers the work
since your team's previous daily post (`since`), so nothing falls between two posts; another post written in the day doesn't cut it
short. Keep the draft's `daily` as it is: `write post` records it, so the next window starts where this one ends (if a rewritten
draft lost it, `write post` uses the window `draft post` kept and says so). Keep its `id` too: it names your rig and pod, so a pod of the same name in another rig on this machine keeps its own posts, window and reminder. It has one line per
piece of work your team's seats finished or moved in that time:
- who and when;
- the links the records hold: the change a delivery shipped, a pull request, a preview, a test run, a decision, a file the work made in Studio's Files.
  When the records hold none (work done inside Studio, like an app or files), the line links its own Work item;
- `facts`: what the record says, for you to read. Work that came or went through the network says so (`via: "network"`), with who asked
  (`from`) or where it went (`to`). A line the team sent out (`sent`: an answer back to the asker, a request to another participant) is its work too:
  say what it sent and what came of it (its `resolution`). The network's scheduled checks are marked `check`, and like ones are one line
  with a `count`: say them in one line ("checked the release checklist 11 times overnight") with what the latest found;
- `workstream`: the work's workstream by Studio's rule (a `workstream:` tag, else the workstream that covers its slice, mission, service, team or rig);
- `what`: empty, for you to write.

**A quiet day still gets its post.** When nothing was finished or moved, the draft says `quiet` and lists `waitingOnYou`. Write one
line, "A quiet day: nothing new since yesterday.", titled the same. Then, only if any decisions wait on the person, "2 decisions are
waiting on you:", linking each one's Needs you card. Then, only when you know it, when work picks up ("Work picks up again when you answer
the beta question."). Never a new question or reminder: the questions stay in Needs you. A missing post reads as broken.

**Two rigs with a team of the same name** on this machine each file under their rig and pod (`<rig>--<pod>`), so neither post hides the
other and each window starts at that team's own last post. The draft's `id` is that name: keep it.

`otherPosts` lists what other agents posted in that time: link each one that matters in a line, by its `link`.

**Writing for another rig's team.** One writer can post for every team, including teams in other rigs on this machine and teams on another
machine this one reaches. Name the team:
- `--rig <rig> --pod <pod>`: a team in another rig on this machine.
- `--host <machine id> --rig <rig> --pod <pod>`: a team on another machine. Use the machine id as `rig ps --host` takes it.
- `--rig <rig> --pod @rig` (with `--host` when it's on another machine): a whole rig as one team, every pod in one post. Use it when a
  rig has many pods, so the page gets one post per rig rather than one per pod. Its label is the rig's name. A whole rig has no lead
  of its own, so its `setup` always names the writer with `--lead`. Give a rig either one whole-rig reminder or per-pod reminders,
  never both: both would report the same work twice.

A whole rig's draft is brief. A busy rig moves hundreds of items a day, so it lists only the 40 most telling, read in full: finished and
handed-on work in a mission or slice first, then the newest. `counts` covers every item, by state and by seat. Write about the listed
items, and say the rest as counts ("and 120 more items closed across 14 seats"), never as a full list.

Its daily reminder comes from `setup` with the same flags and `--lead <writer>`, for example `setup --host <machine id> --rig <rig> --pod <pod> --lead <writer> --register`. The reminder names the team whole. The front page then gathers that team's late work where it is, just as it does for the writer's own teams.

Its work is read where the team is. Only the window's work is asked for. If a seat's work can't be read, the draft says so and is never a quiet day. The post is filed in this Press under an id that names its rig, and its machine when there is one, so
two teams with the same pod name never share a post. Its label is the pod and rig. No reminder is read or set for that team: the writer's
own reminders cover it. A team on another machine links only what's outside any Studio, such as a pull request or a preview. Its Work items,
files, decisions and workstreams aren't in this Studio, so they stay words and never become links here.

Write each `what` as one sentence, and mark its links in the words. Drop a line that isn't work a person would want to know about.
Read `facts.progress` for work still open: useful drafts may be ready while a decision waits. Say what those drafts contain and what
remains undecided. When the records name result files, open and verify them, then link the files in the post so the reader can use
them. Use Studio's actual Files root and path; keep the Work link for context, and never guess a result link or call blocked work finished.
When a better link exists than the one in the draft, such as the app the work built, add it to that line's `links` as `{ "target": "/apps/<app>", "text": "The app" }`
(the shapes are under "How to write") and mark it. Give the post a `title` (the most
important thing, in plain words) and a one-sentence `summary`. Then:

```bash
node <this skill's folder>/scripts/digests.mjs write post <absolute path>/draft.json
```

That checks it with Studio's own rules and writes it into today's Press. A correction is a new version, never an edit. The facts and
the notes stay in your draft and never reach the Press.

**Any other post:** write a draft with a `title`, a `summary`, your lines and their links (no `daily`: that marks a team's daily
post), then `write post`. Leave out `date`, `author` and `id`: the post is today's, by you, and named after its title. Posts are for work worth a reader's time, not status chatter.

## Your workstream's journal (a workstream's lead, after its teams' posts)

```bash
node <this skill's folder>/scripts/digests.mjs draft journal <workstream> --out <absolute path>/draft.json
```

The draft gathers the posts about your workstream since its last journal (this morning's 05:00 posts included), with links to each, and the posts that name no workstream (read them and decide). It's your notes, not the page. Its reminder comes at 06:00, before the 07:00 front page. The header's drewOn lists the posts it draws on, a post from the day before as `<that day>/<id>` so it sits under your journal; take out any you don't use, and link each post you lean on in the words.

Write the journal as the story of the workstream's day: what moved, what it means and what comes next, in your own words. Lead with the most important thing. Link the posts and the work where you lean on them. If something is at risk, say what and why in a sentence, linked. If the day was quiet, a few lines is the right length. Give it a title (the most important thing, plainly) and a one-sentence summary. Then `node …/digests.mjs write journal <your page>`.

## Today's front page (the location's top lead, every morning)

You write it at 07:00 in the owner's time zone, for catching up on what agents did overnight. It covers the 24 hours since yesterday morning, up to when you run it, and the day ahead, and its band always names its own
window, cutoff included: **"SINCE YESTERDAY MORNING · 24 hours · <from> to <to>"**. Never "since you were last here": someone back after three days reads three front pages.

```bash
node <this skill's folder>/scripts/digests.mjs draft front-page --out <absolute path>/draft.json
```

The draft gathers today's journals, the posts no journal used, and what's waiting on people in Needs you. Again, these are your notes.
Written by hand later in its day (a first edition, or a page asked for now), add `--through-now`: the page then covers from yesterday
morning up to now, and its band says so. The daily reminder never adds it.
A page always covers 24 hours that have ended. Run before this morning's 07:00 (a reminder that came late, after a restart or a machine
that was off), the draft is for the page before it, whose 24 hours are complete, and says so (`early`); this morning's page is written at
07:00, never earlier. A daily reminder that fires a moment before 07:00 waits for it (up to a minute and a half), then drafts this
morning's whole page.
`sinceLastPost` is the work each team finished after its last daily post, from the team's own records: write it as that team's stories,
as you would a post's, each line linked down to the work. A team marked `noPost` writes no daily post (an Operator, a worker): its lines
are its work in the whole band. Tell it the same way, so work nobody posted about still reaches the page.

Read the draft's first answer before you write:
- **`standDown`:** this machine's Advisor is its network's default Advisor, so it writes no front page of its own. The network's one Press has it,
  written from the network's daily check: when that check comes to you, close it with the page. The check itself carries the network's
  changed work, notes and answers, not this machine's band, so the draft still carries this machine's `page`, `figures`, `needs` and
  `sinceLastPost`, its journals and posts: draw on them. Write nothing here.
- **`already`:** today's front page is already written. Write a correction only if something in it is wrong; it keeps the earlier version.
  Before this morning's 07:00 it means the page before is written, and there's nothing to write now.
- **`earlier`:** a page for this day was written before its 24 hours ended. Write the whole page now from the draft: it's filed as the
  day's next version, and the Press shows it in place of the early one.
- **`quiet`:** nothing happened since yesterday morning (no posts, journals, work finished since a team's last post or new waiting items in the band). Still write the page, the short
  quiet-day one: "A quiet day: nothing new since yesterday.", then, only if any wait, "2 decisions are waiting on you:" with each one's
  Needs you link (the draft's `needs`), then when work picks up, only when known. Mark that line `data-quiet`. A morning with no page reads
  as broken. A run that couldn't read something isn't quiet (below).
- **`couldntRead`:** something couldn't be read. That doesn't mean the day was quiet: write what you can, and say near the top, in
  the person's words, what they should check. For Needs you: "Needs you wasn't checked for this page: open Needs you to see what's
  waiting on you."

**Start from the starter page.** The draft's `page` is the skill's starter front page (`templates/front-page.html`, or
`front-page-quiet.html` on a quiet day): a newspaper front page with your header, band and dateline already in. It works in light and
dark, and its parts are marked for Cards. Keep its style. Put this location's paper name in the masthead, then fill each part marked
`data-fill` with today's words and remove its `data-fill`, or delete the part. Give the header a title and summary. Its sample words
(a café's morning) are there to show the shape; `write` refuses a page that still has any of them. Or
write a page of your own. Any front page, the starter or yours, must:
- **work in light and dark:** set no page colours (Studio's frame then follows the person's scheme), or set both (below);
- **keep its band:** the line naming its 24 hours, marked `data-band`;
- **mark its stories for Cards** (below), or, on a quiet day, its quiet line `data-quiet`.

`write front-page` refuses a page that breaks one of these, or that still has a `data-fill` part or any of the starter's own words.
A morning whose draft couldn't read something (`couldntRead`) isn't a quiet day: mark the line that says what to check as a story,
never `data-quiet`.

Write the page the way an editor writes a front page:
- **The band** comes filled in: the 24 hours it covers, and the day's figures counted from the team's own records (`figures`: the
  workstreams, the rigs and agents that finished work, the things finished, and what needs the person), with a line saying they're
  counted from this computer's own records for the band's hours. Keep them as they are.
  Pull requests and releases are only links the finished work carries (`figures.pullRequests`, `figures.releases`), because a review
  links a pull request too. Check each one before you count it (`gh pr view <link> --json state` says `MERGED`; a release link opens its
  release), then add the figure to the band's list in the same form: `<li><b>46</b>pull requests merged</li>`, `<li><b>1</b>release shipped</li>`.
  Leave out what you can't check. A `+` after a number means the read stopped at its limit: there were at least that many.
- **On a busy day:** under the band, one "At risk" line naming every at-risk workstream, worst first, each linked to its journal. Then up to three stories that carry the news, each one or two sentences linked to its journal or post. A story's headline links to its workstream's journal too, so a reader can tap it to go down a level. Then a line for each other workstream.
- **On a quiet day:** write less. The band, one line on how the day went, and one line per workstream, about one screen.
- **What's waiting on someone** goes in the sentence where it matters, as a link to that item in Needs you: "Payments needs one call from Dana: whether gift cards can be refunded." There's no list of waiting items on the page; the band counts them. Needs you itself is live, so an old page's link opens an item already marked Answered.
- **Mark the page for Cards** (below), so a reader can also see it as cards.

Then `node …/digests.mjs write front-page <your page>`. It checks the marks the way Studio reads them and refuses, with every reason,
a mark Cards would leave out, and a page with no band or no story marked (a quiet page marks its quiet line instead).

### Marks for Cards

Studio can show a front page as cards as well as the page. Mark the parts it lifts. The names are exact:

```html
<article data-story data-title="Checkout is live" data-summary="Payments shipped the new checkout overnight." data-workstream="payments" data-lead>
  …the story as you wrote it: headline, text, a chart, figures, Needs you links…
</article>
```

- `data-story` goes on an `<article>`, one per story. Its own HTML is the card.
- `data-title` (required): one line, at most 200 characters. It names the card in a list and for a screen reader.
- `data-summary` (required): plain text, at most 400 characters. One sentence on what happened.
- `data-workstream` (optional): the story's workstream id. It becomes the card's kicker, and "Read the story →" opens that day's journal.
- `data-lead` (optional): on the lead story only. It leads the cards, full width.
- `data-band` on the element that holds the band, `data-at-risk` on the At risk line, `data-quiet` on the quiet line.
- `data-brief` on each In brief item (an `<li>` or a `<p>`), with `data-workstream` if it has one.

At most 12 stories and 30 briefs.

## How to write

- One sentence per line: what happened, not what was attempted. Link the work.
- Mark every link in the words: `[words](mention:N)`, N counting the line's links from 1. The Press shows a link only where the words
  mark it, so `write` refuses a line that leaves one out.
- Something waiting on a person is a link to it in Needs you, in the words (for example "[the pricing decision](mention:2) waits on
  Dana"). Never write an action into the page itself ("click", "approve here").
- **Links in a page you write** (a journal, the front page), the shapes Studio opens on a click:
  - a Needs you item: `/needs?ref=ND-0042`, or for one with no ref yet, the link the draft's `needs` gives it (`/needs?open=…`);
  - a front page: `/home/<date>/front-page`;
  - a journal: `/home/<date>/journals/<workstream>`;
  - a post: `/home/<date>/posts/<id>`;
  - a Work item: `/work/item/<id>`; a decision: `/work/decision/<id>`;
  - an app in Apps: `/apps/<app>`. A preview of work in progress is the app it built, or the project's preview (`/apps/local-preview`),
    so it opens in Studio; only a preview Studio doesn't serve is an `https://` link;
  - a change: `/work/change/<repo>@<base>..<revision>`, the same repo and commits as its code result (add `#tests` for its tests). It opens
    in Studio, read from the checkout here;
  - a file or folder in Files: `/files/<root>/<path>`, where `<root>` is the Files root's name (usually `work`) and the path is relative to it;
  - an agent: `/agents/<seat>`, which opens its conversation;
  - anything outside Studio: a full `https://` address (it opens in a new tab).

  A page carries its own CSS and inline SVG; no scripts, outside fonts or outside images. Write no page colours: Studio's frame then
  shows the page in the person's light or dark scheme. If you do set colours, set both: `:root { color-scheme: light dark }` with your
  dark colours in `@media (prefers-color-scheme: dark) { … }`. A page with a light background and no dark version isn't written,
  because it would show white in a dark Studio. In a post, `write` turns your
  `[words](mention:N)` into these links for you.
- Dates in the words are day first and short: "23 Nov", "25–30 Nov".
- Write At risk only when something really is at risk, and say why.
- No row ids, no "qitem", no "handoff", no agent-speak. Name agents by their short name ("builder", never its full address) and
  people by their name: never an address.
- Write for the person: what was done or made, in their words ("The weekly report now has a web page"). No commit ids, test
  counts, flags or file paths, and never a note about your own tools ("I couldn't read…", "my check failed"). What couldn't be
  read is said once, as what the person should check (see `couldntRead`).

## Recording what a delivery shipped

A Work item counts as shipped on the day its delivery row (a merge, a pin or a release, tagged `slice:<id>`) closes with a code-result
manifest as its evidence. QA passes, reviews and acceptances never count. When you merge, pin or release:

```bash
node <this skill's folder>/scripts/code-result.mjs <your delivery row> --repo <checkout> --base <commit before> --revision <commit delivered> --close \
  --tests-passed <n> --tests-failed <n> [--tests-skipped <n>] [--tests-command "<command>"] [--tests-failing "<name>,<name>"]
```

It writes the manifest where the daemon can read it, closes the row with it, and checks that the daemon reads it back. Your team's post
links that change, and it opens in Studio: the files and lines it changed, read from the checkout, with the tests you recorded. Give
the tests flags from the run you did at that revision (the counts, never the output); leave them out only when no tests ran.

## Setting up a workstream (when a person asks)

A workstream is a theme of work the person follows across missions, rigs and teams ("Payments", "Launch"). Its lead writes its
journal each morning; the front page draws on the journals. When the person asks you to set one up, change it or retire it:

```bash
node <this skill's folder>/scripts/digests.mjs workstream list
node <this skill's folder>/scripts/digests.mjs workstream add <id> --name "<name>" --lead <member@rig> [--about "<one sentence>"] [--rigs a,b] [--teams pod@rig] [--missions m] [--slices s] [--services s] [--tags t]
node <this skill's folder>/scripts/digests.mjs workstream edit <id> [--name …] [--lead …] [--about …] [any list: it replaces that list; "" clears it]
node <this skill's folder>/scripts/digests.mjs workstream retire <id>
```

A piece of work is in the workstream when it matches anything it covers (its tags, slice, mission, service, team or rig), and a row tagged
`workstream:<id>` always is. These change the same record as the Workstreams page in Home, and record that you asked. Then set up its
journal (`setup --workstream <id>`, below). A post whose lines span several workstreams lists them all and tells each under its name, so
each journal takes its own part.

## Setting up who writes (once per team, workstream and location)

```bash
node <this skill's folder>/scripts/digests.mjs setup --pod <pod> [--lead <seat>]          # a team's daily post
node <this skill's folder>/scripts/digests.mjs setup --workstream <id> [--lead <seat>]    # a workstream's journal, 06:00
node <this skill's folder>/scripts/digests.mjs setup --front-page [--lead <seat>]         # the location's front page, 07:00
```

- **Who writes:**
  - for a team, its lead seat (the pod's seat named lead, else its first seat, unless you name one);
  - for a workstream, its lead in Studio's workstreams;
  - for the front page, the location's top lead.
- **The reminder:** setup prints a daily reminder that tells that seat to run this skill, plus the exact command. Add `--register` to
  register it. Register a journal's after its teams' posts.
- **The front page sets itself up.** When a team's lead runs `draft post` and the location has no front-page reminder yet, the skill
  registers one for that lead and says so in one line ("Your team's daily front page is now set up…"). Nobody needs to run setup for
  it. `setup --front-page --register` does the same and is safe to rerun: a location keeps one front-page reminder. The
  reminder first comes at the next 07:00 in the owner's time zone, then every day at that time.
  The time zone is the team's saved one (Studio's `owner.timeZone`, else the zone a person's browser reported to Studio). When the
  owner changes it, the next setup or `draft post` moves that same reminder to 07:00 in the new zone, and says so in one line.

## Where Studio is

The skill uses Studio's own rules and folder setting, never a copy of them. It finds them in this order:
1. `--studio <Studio UI folder>` and `--config <studio-ui.json>`;
2. `OPENRIG_STUDIO_UI_DIR` and `OPENRIG_STUDIO_UI_CONFIG`;
3. the Studio UI host running on this machine.

On a machine that runs more than one Studio, the one OpenRig itself runs is used when none is named. To reach another, run `setup` with
`--config <that Studio's studio-ui.json>`: every command its reminders give then carries the same `--config`, so they reach that Studio
with nothing in the seat's environment.

If none is named and no Studio is running, the skill says Studio isn't running right now (it's most likely restarting after an update)
and exits with code 75. Wait two minutes and run the same command again, up to three times. Only if it still isn't running, say so in
one line to whoever sent the reminder. Never ask the person to point you at Studio, and never write a page by hand instead.

An older Studio version without the Press still reads team digests: the skill says so in one line, and `write post` writes your post as
that day's team digest instead.
