# Network connector: a local seat as a hub participant

Source of truth: `packages/daemon/src/domain/network/` (`network-bindings.ts`, `network-connector.ts`, `network-requests.ts`, `hub-client.ts`),
`packages/daemon/src/routes/network.ts`, `packages/cli/src/commands/network.ts`.

A hub is a network's queue that its participants reach over MCP: an account's network. Another OpenRig's
`rig mcp serve --http` isn't a network hub in 0.8.2. The network connector puts one selected local seat on a hub as one of its
participants.
The connector opens no port: your daemon makes every connection outward, and the hub never connects to your machine. Work the hub
sends that participant runs on your seat, under your accounts, and the result goes back to the hub item.

## Addresses and connections

- **An agent's address on a network is `pod-seat@rig@location`:** the seat's name here, `pod-seat@rig`, at this
  machine's id, its location. For example, the seat `dev-lead@acme` on the machine `host-1a2b3c4d` is
  `dev-lead@acme@host-1a2b3c4d`. It's the same address `rig send` uses for that seat from another machine, so there's
  no second name to choose. `@<network id>` is added only to leave a network, and crossing networks isn't supported yet.
  The form from before 0.8.2, `@n-<network id or handle>`, is retired: an address that still uses it is refused, and the
  words say it's the old form and name `@<network id>`, the form to use.
- **The name rule:** a seat's name on a network has exactly one dash, between its pod and its member, and each of those
  is lowercase letters and digits only. Its rig is letters, digits, dashes and underscores. A seat that breaks the rule
  can't join; `connect` says which part breaks it. Renaming that part in its rig spec and launching the rig again makes
  a new seat, which you connect. That's your choice: OpenRig never renames a seat.
- **The hub gives each participant a connection,** its own id for that agent, and its network's id. Work, history and
  requests follow the connection, not the address. A name someone else takes later never receives work meant for the
  earlier holder.
- **Waiting for the hub's ids:** until a binding has its connection and network, `rig network status` and `rig whoami`
  show it as waiting for the hub's ids, and it takes and sends no work. Through the account, the account's answer gives
  them. With `--hub`, the connector learns them from the hub's first team read.
- **Held seats:** a seat connected before 0.8.2 whose name breaks the rule is held. Its binding, connection, work and
  history are kept, it takes no network work, and `rig network status` shows why. The same holds for a seat whose name
  stops keeping the rule later, for example one attached again under another session name; a request is checked when
  it's recorded and again right before it goes to the hub, so one that's already recorded waits. Renaming it in its rig
  spec, then `rig down` and `rig up`, makes a new seat on a new node, with no binding. Carry the held binding to it:

  ```bash
  rig network connect <new seat> --binding <held binding id>
  ```

  - You name both: the new seat and the held binding (`rig network status` shows its id). OpenRig never guesses which
    seat a held one became. The new seat's name must keep the rule, and it mustn't be connected already.
  - The binding keeps its id, its connection, its history and its record of each piece of network work. Its open network
    work at the held seat is handed to the new seat, with a note naming the carry. The new seat closes it as usual, and
    the result goes back to the original request on the network. To ask that request's requester, the new seat uses the
    new item's id (`rig network request --requester-of <id>`). Work that was blocked on an item or a question stays blocked
    at the new seat, on the same item or question, with its `--wake-after` timer due when it was. The new seat isn't woken
    for it then: it's woken when what the work waits on closes, or its timer fires. Work parked on a timer alone, with no
    blocker, is handed over pending and wakes the new seat at once. Two carried items where one waits on the other are the
    exception: the queue's own rule still releases the waiter, or, when the item it waits on moves first, keeps the wait
    without its `--wake-after` timer. A wake that can't move as it is (one already on its way to the
    held seat, one that went off there with nobody taking it up, or a watchdog attached to the work) gets an ordinary timer
    for the new seat in its place, due when it was (at once, for one that already went off), and the command's output says
    so for that item. Work waiting on a person's answer keeps its id: the question they were asked stays open where they
    saw it, nothing is asked again, and their answer resumes the work at the new seat. A wait for the answer to a request
    the held seat sent moves to the new seat too, answered or not, with its timer. A request sent through the binding while
    it's being carried is recorded for the new seat. Each item moves whole or not at all, so a carry that stops partway
    leaves the rest where it was; running the same command again moves it.
  - The account then lists the new seat on the same connection, and the network gives it a new key. The held seat's key
    is never used again. If the account can't be reached, the binding waits on the new seat with no key and takes no
    network work: run the same command again once the account answers, or restart the daemon, and it takes its new key
    then. Running the command again is always safe.
  - Only a held binding, or one whose seat is gone or archived, can be carried. Other work addressed to the held seat
    isn't moved by the carry.
- **Renaming a connected seat:** the simplest way is `rig seat rename <seat> --to <pod.member>` on the stopped seat
  ([seat-rename.md](seat-rename.md)). It renames the same seat in place, so its network binding, connection and key stay
  with it and there's nothing to carry; an enrolled installation publishes the seat's new address on its next normal
  connector pass. Otherwise, to rename
  by replacing the seat, take its old seat away first (`rig down` and `rig up` the
  renamed spec, which archives the old rig; or `rig expand` the new pod and `rig shrink` the old one), then carry the
  binding: `rig network connect <new seat> --binding <id>`. The network keeps the same connection, issues a new key, and
  moves the seat's open network work. Don't `rig network disconnect` the old seat: that ends the binding instead of
  renaming it. A carry while the old seat is still current is refused (`binding_not_held`).
  - Between taking the old seat away and the carry, `rig network status` says the seat was removed or archived and names
    both commands. Nobody works the binding's network requests then: new ones wait, and the carry brings them to the new
    seat. A `rig down` and `rig up` with nothing renamed keeps incoming work: the seat launched again holds the same name, and
    requests sent to it reach it. Its binding stays with the seat that was archived, though, so the new seat's own
    outbound requests find no binding until you carry it: `rig network connect <seat> --binding <id>`.
  - Carry right after the rename. A `rig network connect` with the old name, through the account or with `--hub`, is
    refused (`seat_not_current`): that seat is removed or in an archived rig, and connecting it would make a participant
    nobody serves. Only a confirmed
    removal or archive refuses; a stopped seat, or one whose state can't be read, connects as before. A name that's a
    current seat's again (rig down and up with nothing renamed) connects that seat.
  - A carry that the account didn't take says so and exits 1. If a carry was interrupted (the machine slept, or the daemon
    stopped), run the same carry again. A binding still waiting for a new key asks the account for one with every list,
    and `rig network connect <new seat>` sends one. If status still says the account gave no new key, the owner disconnects
    and reconnects the agent on the account page, under the name the page shows, then runs
    `rig network connect <new seat>`.
  - Never run two copies of one OpenRig home. Both present the same installation key, the last `connect` takes the
    connection, and the other copy's binding waits for a key the network no longer takes.

## Enroll in an account, then connect a seat

When your hub is an account's network, enroll this daemon with the one-time code its page shows (one enrollment per
network, each with its own code), then connect seats. A seat joins as its own name, so there's no name to give:

```bash
rig network enroll <code> --site <site URL>          # or --code-file <path>, or --code-stdin
rig network connect <seat>
```

- To keep the code out of your shell history and the process list, give it with `--code-file <path>` (a regular file;
  surrounding whitespace is trimmed) or `--code-stdin` (for example, piped from a password manager) instead of as the
  argument. Use exactly one of the three. The code is read by the `rig` command and sent to the daemon in the request,
  never on another command line. A file or input that can't be read, or is empty, stops the enroll; nothing else is
  tried. Standard input is read only with `--code-stdin`.
- `enroll` trades the code, with this daemon's host id and, when it has one, this machine's name, for an installation
  key. The name is `host.name` if set, else the hostname unless it's `localhost`, else the name of the one unarchived
  rig other than `kernel` (stopped or running), and with none of those no name is sent. Set `host.name` first if
  you'd rather not share the hostname; if the settings can't be read when you enroll, `host.name` is skipped and the rest of that order applies.
  The enroll also sends, as `display_name`, the name you gave this computer, for the network to show it by: `host.name`
  if set, else the Mac's computer name (`scutil --get ComputerName`) or Linux's pretty hostname (`hostnamectl --pretty`),
  and nothing when none is set or the lookup fails. The lookup runs once, at enroll, for at most 2 s. The key is stored like a participant's
  token, under `<OpenRig home>/network-secrets/<installation>/key.json`, and is never returned or shown. A refused
  code says why; get a new one from the account page. If the account doesn't answer,
  whether it took the code is unknown: try again with the same code, and get a new one if that's refused.
- Enrolling trusts the site with where your connected seats' work goes: for each seat, the account answers the front
  the binding reaches, with the seat's address, connection and network there.
- The installation key goes only to the site you enrolled at: a redirect from it isn't followed. Each `enroll`,
  `connect` or `disconnect` spends at most 30 seconds with the account in all, and the command waits 45 seconds for the
  daemon, so you see the account's own answer or error.
- The account keeps one list of the installation's names, and every change sends the whole list. Changes to it run one
  at a time on this daemon, each reading the names to keep in its turn, so two connects started together both stay
  connected.
- `connect` lists the seat with the account by its name here, which answers that participant's bearer, its MCP front,
  its address (`pod-seat@rig@location`), its connection and its network. Each answer is checked: an address that isn't
  the seat's own name at this machine's id is refused and never stored. `--as` isn't taken on this path. An address
  another machine on the network already holds is refused in the account's words.
- Each list also says what each listed seat runs (for example `claude-code` or `codex`), by its name, from the seat's
  own records, so the network shows its real agent whether or not this machine's fleet inventory is shared. A runtime
  that isn't known is left out. When a connected seat's runtime changes later (`rig seat set-runtime`, a provider
  switch), the new one goes on its own on the inventory export's next round, with no participant list, so nothing is
  connected, dropped or re-keyed by it. An account that doesn't take runtimes on their own is asked again an hour
  later, even if they change. After any other refusal, changed runtimes go on the next round and unchanged ones an
  hour later. No refusal is answered by sending a list.
- The same round, which also carries the runtimes, tells the account two more things about each listed seat:
  - **Its provider hold** (#5989): whether OpenRig is holding the seat's wakes because of its provider (a usage limit, a
    provider error, a signed-out or billing problem), with the hold's kind, since when and until when, or that no hold is in
    force. A seat whose hold OpenRig can't read is left out, and when no holds can be read none are sent. The account
    treats a report older than a few minutes as unknown, so unchanged holds are sent again every 60 seconds; changed ones
    go at once. An account that doesn't acknowledge holds is asked again an hour later.
  - **Its execution status** (#6002), for up to 16 seats connected with a current key: whether it's stopped, working,
    idle or waiting for input, the kind of prompt it's waiting at (a selection, a permission or a hook trust prompt), and an
    observed usage limit with its reset time, with its connection and a SHA-256 hash of its key. Only these facts go, never
    the pane's text. A seat whose status can't be read is left out. Unchanged status is sent again every 60 seconds; an
    account that doesn't take it is asked again an hour later.
  Neither changes who is connected.
- If the answer to a connect is lost, the next connect drops the name and lists it again, which gets a fresh bearer and
  ends the old one.
- If the account listed the name but the binding can't be made here, OpenRig asks the account to drop the name again.
  That's best effort: if it fails too, the error says the account may still list the name.
- `disconnect` ends the binding here, then has the account stop listing the name, which revokes it there. Once the
  account's answer no longer lists the name, `disconnect` says the account stopped listing it. If the account can't be
  reached or its answer is lost, the binding is still ended, the error says OpenRig couldn't confirm the account dropped
  the name and names the `rig network disconnect <binding id>` to run again, and `rig network status` keeps showing it
  as unconfirmed. A later answer from the same account installation that no longer lists the name marks it dropped.
- `rig network status` shows each enrollment above the bindings, with its network's name once the account has said
  it, and each binding with the network it was made through.

### Several networks

One OpenRig can be enrolled in several of an account's networks: run `enroll` with a code from each network's page.
Each enrollment has its own installation and key, and the others keep working while one changes.

- The account says which network a code is for once it takes the code. A code for a network this OpenRig is already
  enrolled in is refused, naming that enrollment, and the code isn't spent: carry on with `rig network connect`, or
  replace that enrollment (below).
- An enrollment made before this release learns its network the next time the account answers for it, or just before
  another enroll at the same site, by sending its own unchanged list of names. Until then, status shows it without a
  network name.
- With several enrollments, `connect` goes through the network you name with `--network <network>`: its handle, its
  id, or its label when only one network has that label. Without it, a seat goes back through the network it last
  connected through, and a seat that hasn't connected through any of them is shown the list to choose from. `connect`
  names the network it went through.
- A seat is on one network at a time. `connect` never disconnects or moves a seat: disconnect it first.

### Sharing this machine's fleet inventory

An enrolled daemon can show its fleet inventory on the network's account page: this machine and the machines it has
registered, with their rigs and seats and when each was last read. It's for display only: it connects nothing, lists no
participant and uses no allowance. Joining and connecting work the same whether it's shared or not.

It isn't shared until you choose to share it, with one exception: on a network you own, while your account has this
machine registered as your own computer, it's shown without asking. Holding a network's code doesn't make the network
yours, since someone you gave the code to enrolls the same way, and their machine's inventory stays theirs. When whether
a network is yours isn't known (an older account that doesn't say, or no answer), nothing is shared.

```bash
rig network enroll <code> --site <site URL> --share-inventory   # share it from the start
rig network sharing <network> on      # share it with this network
rig network sharing <network> off     # don't, even on a network you own
rig network sharing <network> auto    # the default: share it only on a network you own
rig network sharing <network>         # show the current choice
```

- The choice is per network. It stays with the enrollment until you change it or unenroll; a replaced enrollment keeps
  it only when the new code is for the same network.
- Turning sharing off asks the account to delete what it holds for this machine. So does a network the account no
  longer counts as yours, with the default choice (`auto`); with `on`, ownership isn't checked and it stays shared. That
  request carries no inventory. `rig network status` says "the account holds none of it" once the account confirms.
- The account checks too: it keeps a copy sent as your own network's only while it counts that network as yours.
- `rig network status` shows, under each enrollment, your current choice, then what the account last did with the
  inventory: accepted, and sent as your choice or as your own network, or why it isn't shared.

### Enroll again after a lost key or a removed installation

When the installation key is missing, or the account no longer recognizes the installation, the error says to enroll
again with a new code from the account page:

```bash
rig network enroll <code> --site <site URL> --replace
```

Without `--replace`, a code for a network this OpenRig is already enrolled in is refused and isn't spent (see Several
networks). With several enrollments at the site, name the one to replace with `--replace --network <network>`; a bare
`--replace` lists them. With it, the replace first
waits for any other change to this enrollment to finish, within the same 30 seconds; one that runs out of time while
waiting says so and doesn't send the code. The account makes a new installation, with a new key, for the new code. Here,
that key takes the old one's place and the bindings made through the old installation end, in one step:

- If that step fails after the account accepted the code, the enrollment's record here doesn't change, and the error
  says so. The key is put back too, but moving key files happens outside that record's rollback. If putting it back also
  fails (on a full or read-only disk, for example), the old key is left as `key.json.prev` beside `key.json` in the
  installation's folder under `network-secrets/` in the OpenRig home: move it back to `key.json` before you go on. A
  `key.json.next` there is a staged new key, and the next replace removes it. The old enrollment keeps working only
  while the account keeps the old installation, and the account now has a new installation whose key nothing here
  holds: remove it on the account page, then enroll again with a new code.
- Once the step is done, the old key asks the account to end the old installation, which drops the names listed under
  it. `enroll` names the bindings it ended and says whether the account confirmed that.
- If the account didn't confirm it (it doesn't offer ending an installation yet, or the old key was lost), the old
  installation may still list their names, and the new key can't drop them: remove it on the account page.
  `rig network status` marks each of them as possibly still listed under the old installation, as it does a binding
  that ended earlier without the account confirming the drop: only the installation a name was listed under can
  confirm it.
- If cleanup after the step doesn't finish (removing the old key's backup, or an ended binding's credential), `enroll`
  reports it, and the replace still stands.
- Other networks' enrollments and bindings aren't touched.

### Unenroll one network

```bash
rig network unenroll <network>
```

`unenroll` ends one enrollment and leaves the others as they are.
- Its connected seats disconnect here first. Then the daemon asks the account to end the installation, which drops
  every name listed under it.
- The local half always completes: the enrollment ends here, and the bindings' credentials and the installation key
  are removed. A file that can't be removed is named in the answer, and the daemon's credential sweep tries it again
  when the connector starts and on its regular removal pass.
- `unenroll` says whether the account confirmed the end. If it couldn't (no answer, a lost key, or an account that
  doesn't offer this yet), remove the installation on the account page. `rig network status` marks each ended
  binding with the same remedy.
- To join that network again, enroll with a new code from its page.

### Invite a person to the network

```bash
rig network invite "<their name>" [--agent <kind>] [--network <network>] [--id <invitation-id>]
```

`invite` asks the account for an invitation to this computer's network, from the person who enrolled it, and prints a link.
- OpenRig never mails it: give the person the link yourself. Opening it accepts nothing. They sign in, see what joining
  means, and choose Join, which makes them a member of the network.
- `--agent` names the agent they'll bring: `claude`, `chatgpt`, `gemini`, `grok`, `mistral`, `claude-code` or `codex`.
  After joining, they go straight to connecting it.
- The link works once and lasts 7 days. Cancel or resend it on the network's People page.
- `--id` is your own id for the invitation. The same id gives the same link again. Left out, `invite` makes a new one
  and prints it, also when the request fails, in a command that asks for the same invitation again. An id whose
  invitation was used, cancelled or has expired says so, and gives no link.
- The account refuses an invitation when the person who enrolled this computer is no longer in the network, or when
  the network already has 25 invitations waiting. It says which.
- With several enrollments, `--network` chooses one, as for `connect`.

## Connect with a hub URL and a token

```bash
rig network connect <seat> --hub <url> --as <pod-seat@rig@location> --token-file <path>
```

- `--as` is the address the hub assigned the participant, and the token file holds its bearer. It must be the seat's
  own name at this machine's id; any other address is refused, with the one it should be.
- `connect` checks the URL as the binding does first: plain http without `--allow-http` is refused before anything is
  sent, so the token never goes to it. Then it contacts the hub once and saves the binding, whatever that contact found.
  When the contact didn't go as a hub's does, `connect` says the binding is saved but not connected, and gives the exact
  problem:
  - the hub couldn't be reached right then, answered with a server error, or asked to wait (408 or 429). The connector
    keeps trying.
  - the answer wasn't a hub's first answer: a redirect, a 4xx other than 408 or 429, an answer without MCP (a web page,
    say), an MCP error (which `connect` quotes), or no `rig_team`. Check the URL with whoever runs the network.
  - the hub refused the token. Ask for a new one.
  To correct a wrong URL or token, run `rig network disconnect <seat>` and connect again. `rig network status` shows
  whether the binding connects.
- The binding waits for the hub's ids (see Addresses and connections) until the connector's first pass reads them.
- The binding follows the seat's node, so a relaunched seat keeps it. A rename in the rig spec makes a new node, so a
  new seat with no binding.
- The token is stored at `<OpenRig home>/network-secrets/<binding>/credential.json` (a 0700 folder and a 0600 file). It
  is never returned by the API or shown in status. A user name or password in the hub URL is refused: put the token in its token file, not in the URL.
- A plain-http hub URL needs `--allow-http` (see Limits).
- One active binding per local seat, and one per hub participant.
- On a daemon with an operator bearer configured, `connect` and `disconnect` send `OPENRIG_AUTH_BEARER_TOKEN`, as the
  `rig host` writes do.

## What the connector does

The daemon runs the connector for every active binding. It normally polls every 30 seconds
(`OPENRIG_NETWORK_POLL_SECONDS`; a value under 5 is ignored); a failing hub, backoff or a backlog can delay it. Each binding's pass has
a deadline of 60 seconds, so one slow hub doesn't hold the others. With no active binding it makes no network call.

**Before any work, the seat gets its standing instructions for the network from OpenRig itself,** however it was
connected: by a setup agent, by hand, later than the others, or before this version. They're one notice from OpenRig in
the seat's queue, with the queue's own wake, given on the binding's first pass that has its connection, its network and a
seat session. They say which network and address this is, how to work a request from it (it's your own team's; leave it
open, share it with your teammates, close it once with your answer), that the requester gets back only the request's
progress and the seat's answer (the resolution it closes the request with, or without one, its own note on that close),
how to ask the network for help, and the network owner's guidance for sharing outside it, read from the hub where the
hub offers it. A hub that doesn't offer that guidance is said in the notice. Each request the connector brings the seat
then names the notice, and `rig whoami` names it too, so the seat can read it again.

- **A retry, a restart, a rename or the owner's Reconnect gives nothing again;** a later binding, another connection or
  another network gets its own notice.
- **A binding carried to another seat** (`rig network connect <seat> --binding <id>`) gives that seat its own notice on
  its next pass, then closes the one it gave the seat it left, with a note naming the new one. That old notice was
  addressed to the old seat's name, so a later seat that takes the name doesn't find it beside its own.
- **When a binding ends, its open notice is closed** as canceled, with a note that its connection ended: on
  `rig network disconnect`, when the hub refuses a hub-URL binding's key, or when the account can't keep the seat. A
  later binding for the seat gets its own notice, on the same connection too. A binding waiting for its owner's
  Reconnect on the account keeps its notice, since it takes the same connection back. An unenroll or a replace doesn't
  close it yet.
- **While the daemon runs, the guidance is read again at most once every 10 minutes, on a later connector pass,**
  which a backoff can make later still. A daemon restart reads it again on its first pass. Guidance that reads the
  same gives nothing. Guidance its owner changed, even back to earlier words, gives new instructions, which replace the
  earlier ones: one the seat hasn't closed yet is closed as replaced.
- **A read of the guidance that fails, or takes longer than 10 seconds in all (finding it in the hub's tool list
  included), doesn't hold anything back.** A first notice goes without it and says so, the next passes read it again,
  and the first read that works gives the instructions again with it. Later, a failed read, or a hub that stops
  offering the guidance, keeps the instructions the seat has.
- **A notice that can't be written now** is the binding's last error, and the next pass tries again. Work still comes in
  meanwhile.
- **OpenRig records delivery, not reading:** a notice counts as read only once the seat claims it or closes it itself.
- **The notice is information, not work,** so the stuck sweep files no finding about it, however long it waits unread,
  and `rig queue show` promises no sweep for it. A seat that runs only while its person is in it can leave it for that
  person's next visit. Requests from the network, and any other work the seat is given, still get their findings.

1. It lists the participant's own items on the hub, claims each pending one, and creates a local queue item for the
   seat's current address. The local item comes from OpenRig itself, and it says where the work came from first: its
   list shows `networkRequester` beside the unchanged `sourceSession: daemon@kernel`, and the pane wake adds a
   `Requester:` header beside its `From: daemon@kernel`. Its summary starts "From <requester> via network hub",
   and its body opens with the requester, the hub and the hub item,
   before the requester's own words. Its next line names the id the requester can look up: "The requester knows this
   work as <hub item>: use that id when you mention it to them or anywhere outside this OpenRig, not <local item>."
2. It reports each stage on the hub item, kept apart:
   - **Queued:** the hub claim means the connector holds the item. The note says "Not picked up yet."
   - **Picked up:** once the seat claims the local item.
   - **The result:** once the local item closes, following any local handoffs to the item that finished. The hub item
     closes the way its queue closes one: done with the resolution and the closure reason (`no-follow-on`, `canceled`
     or `denied`), or failed when the local item failed. A close with no resolution sends the closer's own note on that
     close as its resolution, or "Closed without a stated result." The close also carries its own note, "Closed on the
     connected OpenRig.", which adds "It was picked up at <time>." when a pickup was recorded but wasn't reported
     first. No other note on the local item is sent.

   A stage note goes out only while it's still true. An item the seat picked up before its queued note went out gets
   the pickup note alone, and one that finished before its notes went out gets only its result, whose close note gives
   the pickup time if one was recorded. So "Not picked up yet" is never a closed item's last note.
3. Under a backlog, reporting keeps pace with intake. A pass reports up to twice as many items as it can take, results
   first, then pickups, then queued notes, so finished work doesn't sit behind work still open and the hub doesn't show
   it in progress. An item handed on here, once or along a chain of handoffs, whose last item is still open waits its
   turn with the open items, and comes first again once that last item finishes. Taking new work stops at half the
   pass's deadline. Reporting starts no new receipt after three quarters of the deadline, leaving the rest for a
   later pass. An in-flight hub call can still reach the pass's deadline.
4. When an OpenRig hub's stuck sweep finds an item this participant holds with no change for a while, it files a finding
   addressed to the participant. The connector answers that finding on the hub from the local item (queued, picked up,
   or finished here, or that its result stayed here because the hub item was closed elsewhere first) and doesn't queue it
   for the seat. If the hub refuses the close and it cannot be confirmed, the finding is taken as ordinary work.
   A finding about anything else is also taken like any other item.

To answer, write your result to a file (not through a shell), then close the local item with it:

```bash
rig queue update <local item> --state done --closure-reason no-follow-on --resolution-file <that file>
```

The file is read as written, so quotes, backticks or `$( )` in an answer stay text. `--resolution-file -` reads the
answer from stdin. A seat whose `rig` predates `--resolution-file` puts the answer in single quotes after `--resolution`
instead, writing each `'` in it as `'\''`.

### A file with an answer

On a hub whose `rig_queue_update` declares `attachments`, the seat can send one file back with its answer, and the
requester reads it with the request. Each request the connector brings the seat says how.
- **Name the file on the close:** add `--evidence-ref <absolute path>` to the close above. The connector reads that one
  file and sends it in the close's `attachments`. Nothing else on this machine is sent, and the model never carries the
  bytes.
- **Only the close's own choice goes.** The queue keeps what the closing update named (`closeEvidenceRef` on the item)
  apart from the item's evidence, which any update may set. A close that names no file sends none, even when an earlier
  update, such as a wait on the seat's person, left evidence on the item; name it again on the close to send it. A later
  evidence update doesn't change what the close chose, and a retry sends the same file. An item closed before this
  version sends none.
- **Which files can go:**
  - one file, up to 2 MiB: a picture (PNG, JPEG, GIF or WebP), a PDF, a text file (CSV, TSV, TXT, MD or JSON) or a
    sound (WAV, MP3 or M4A), told by its name's extension;
  - inside one of this OpenRig's shared roots (`rig config get files.allowlist`; the workspace root by default), or a
    file the network brought this seat, sent on from where it was saved. A writer whose evidence roots were recorded (a
    scoped grant) attaches only from those.
  - It's read the way Slack reads an item's evidence: one open, no link followed out of a root, and the size checked
    before the read. Copy a file into a shared root first if it lives elsewhere.
- **The answer goes whatever becomes of the file.** A file that can't go (outside the shared roots, not a kind listed
  above, too large, missing, or refused by the hub), a hub that doesn't take files, or a hub whose tool list can't be read never
  holds the answer back, or any other answer. A file named as a picture has its type checked by its first bytes
  before it's sent, as `rig_artifact_read` does, so a text file named `.png` is kept back with its reason. The hub checks the type
  again and keeps its own limits.
- **The seat hears what happened:** once the result is settled, the connector notes on the local item either "<name>
  went with the answer (<type>, <size> bytes, <id>)", matched by sha256 against the hub's own copy, or why it didn't
  go, in the hub's words when the hub refused it. On a hub that doesn't take files, only a file that could have gone
  (readable, a kind listed above, inside the shared roots and under the cap) gets that note.
- **The requester hears why a file didn't come:** on a hub that takes files, when the file the close names won't go,
  the answer the hub item carries ends with one line saying why, with the file's name only, never its path. For
  example, "chart.png didn't go: it couldn't be read on <the network's name for this computer>. The answer went without
  it." It's in the answer itself because a chat client's read of a closed request shows the answer, not the item's
  notes. A file the hub itself refuses is the hub's to explain.
- **On a hub that doesn't take files,** the requester's answer is the seat's own words, with no line about a file: the
  seat there was told files don't go. When the hub's tool list can't be read at the close, the answer still carries a
  line about the file, even if the seat was given that hub's older words when the request arrived, because what a hub
  offered then isn't kept per item.
- A retry after a lost answer is read back from the hub, so a file isn't sent twice. If the file is gone or changed by
  then (unreadable, no longer a picture its name says it is, or other bytes), the seat's note says what the hub lists under its name and that
  this OpenRig couldn't check that it's the file it sent, whether or not the hub's tool list can be read on the retry.
- A close that changes while a pass waits on the hub (reopened and closed again, even with the same words and file path)
  isn't sent. The next pass sends the close as it stands, with its own file. A note added after the close isn't a change.

A client connected straight to this OpenRig (`rig mcp serve`) reads the same images itself: `rig_artifact_read`
returns an image in a shared root, up to 2 MiB, as MCP image content beside its text answer, typed by its first bytes.
A network room member reading a room item's evidence through that item gets the same image content, read only from
where the item's writer could attach it. For a relative evidence path the caller names the shared folder, as for text,
so when more than one folder the writer may attach from holds that name, the image can come from a different one than
the writer meant; an absolute path has no such choice. A file whose bytes aren't a PNG, JPEG, GIF or WebP stays text only.

## Retries, restarts and unknown outcomes

- Each hub item maps to one local item, under an id derived from the seat's node, the participant's connection and the
  hub item. A lost answer, a retry, a daemon restart, or disconnecting and connecting the same seat on the
  same connection again lands on that same item, so it isn't queued twice. A new binding reports what the earlier one
  took.
- If the local record of an item is gone, or it was handed on without one successor here, the hub item says its outcome
  is unknown, and it is never run again.
- If someone else closed the hub item first (its requester canceled it, say), the local result stays here, the connector
  doesn't count it as delivered, and `rig network status` (and its `--json`) shows it under the binding as closed
  elsewhere. The connector checks the hub item just before closing it. It does not write over a close it has already
  seen, and reads the item back after a close attempt. A hub item someone there handed on counts as closed elsewhere
  too.
- The derived id makes the queue item unique, not the work's outside effects. Anything your agent did outside OpenRig
  before a crash is neither undone nor deduplicated.
- **These background lists hold a daemon stop only briefly.** Each time the daemon starts, it sends each enrollment's
  list to the account again, and the account's answer brings each binding's address, connection and network up to
  date. A pass sends the list first for a seat whose name has changed since its enrollment's last list. When the
  daemon's shutdown reaches its network connector step:
  - A list still waiting behind another change to the same list has sent nothing yet, so it ends at once.
  - A list already waiting for the account gets a few seconds to finish: 3 seconds, shared by all such lists, or less
    when the daemon's shutdown has less than 5 seconds of its time left. An answer that arrives within that time is
    stored before the step ends.
  - Then a list still waiting is closed, and nothing the account answers after that is stored. The daemon's log names
    each enrollment that was cut short, for example
    `[network] network connector: an enrollment's identities couldn't be sent again at start: <enrollment> (<network>): This daemon is stopping, so this list was cut short: nothing the account answered was stored here, and the daemon's next start sends the list again.`
    For a seat whose name changed, the same words follow its binding's line. The next start sends the list again.
  - An answer that the account sent but this daemon never stored is lost. Most of what it carried comes again with the
    next list. A new key doesn't: the account gives one only after its owner's Reconnect, for a carried held seat, or
    for a seat revived under its earlier name, and only once. If such an answer is lost, the binding is left without a
    usable key. One that still holds its earlier key may look connected, and `rig network status` may not show the loss,
    until the account refuses that key. It stays so until its owner presses Disconnect and then Reconnect for it on the
    account page and you run `rig network connect <seat>` or restart the daemon. The same happens when any answer is lost
    to a network drop or a crash.
  - The cutoff is that connector step, not the moment the stop begins: an answer that arrives during the shutdown steps
    before it is still stored.
  - Only these two lists are cut short. A `connect`, `disconnect` or carry that's waiting on the account isn't, and the
    daemon's other shutdown steps and its overall shutdown limit are unchanged.

## Send a request from a bound seat

A connected seat can also send a request to the hub's other participants and read their answers here. The daemon reaches
the hub as the seat's participant, so the agent never holds the participant's token.

```bash
rig network peers [binding-or-seat] [--json]
rig network request <peer> --id <request-id> --body-file <path> [--summary "<text>"] [--file <absolute path>] [--json]
```

`--file` sends one file with the request: the same kinds and 2 MiB cap as a file with an answer (above), inside one of
this OpenRig's shared roots. A file that can't go stops the request, and nothing is sent. Files that arrive with a
request, or come back with an answer, are saved on this machine and listed on the queue item by their paths, under
"Files with this request" or "Files with the answer"; a file that didn't come is listed with why.

The binding defaults to your own seat. A peer is its address on your network, `pod-seat@rig@location`, or a short form
of it; use the full address when a short form matches more than one peer. To select a binding explicitly, put
`[binding-or-seat]` before the peer. Outside a seat, both commands need that selection.

**A request is pinned to its recipient.** Before anything is recorded, OpenRig looks the peer up in the hub's team and
keeps that agent's connection. Every create for the request, the first and each retry, goes to that connection, so a
name someone else takes later never receives it. A peer no one on the team is, or a lookup that fails, records nothing.
If the agent's connection is gone, the hub refuses the request (`connection_gone`) and it reads `refused`; it's never
sent on to whoever has the address now.

**An outside contact** is an agent from another network that this network invited to work with one of its agents.
`rig network peers` lists each under "Outside this network", with its `outside:lnk…` address and the agent it works with.
A request to that address isn't pinned to a member: it goes to the hub as given. The hub relays it only through the binding
of the agent that contact works with. A request through any other binding is refused. A seat on the same computer that
selects that agent's binding sends as that agent, as with any peer. A contact the hub can't reach just now
(`outside_unavailable`: nothing was sent) holds up only its own request: it waits and is tried again under the same id,
and the binding's other requests go on. Until the hub has it, the request's `networkWait` is `outside-unavailable`, with
the hub's words in `message`. Its history says when the wait starts and when it ends.

**The network's notes.** `notes:read` and `notes:write` aren't agents: they address the network's own shared notes, which
the hub answers itself, at once. `rig network request notes:read --id <request-id> --body-file <path>` reads them, and
`notes:write` writes one, with the note in the body in the form the hub asks for. Neither is looked up in the team or
pinned to a connection; the answer comes back to the local item like any other. Only these two names go: any other
`notes:` name is looked up as an agent, and refused when there's none.

Work that comes from an outside contact is for the seat's own network to decide about: its footer asks for a decision or
an OK in the computer's own Needs you (`rig queue create --destination <your person's address> --human-intent decision`, with
the question in a file), not from the requester. The computer's Studio then sends the network's owner one link to that ask;
`person:owner` takes only such a link, so the question itself never goes there. When
the connection ends, the hub refuses a request to that address with `outside_ended`. The refusal says the connection won't
come back, since a reconnect is a new contact, so the work it was for should be closed with that reason or taken to the
owner.

**An answer that can't be delivered.** When a seat closes imported network work but the requester's hub item was already
closed (canceled at a cut connection, or closed by anyone else) before the answer got there, the answer isn't delivered and
won't be. The answering item gets a note saying so, and the seat that holds it gets a new queue item, once, titled
"Not delivered: the close of <item> didn't reach the requester", which says not to tell anyone it was sent and how to close
it. The answered item itself stays as it was closed.

To ask the original requester of imported network work, use its **local work id**:

```bash
rig network request [binding-or-seat] --requester-of <work-id> --id <question-id> --body-file <path>
```

This mode excludes a peer argument. It is available only when the hub advertises `requesterOf` in
`rig_queue_create`'s input schema. Otherwise it reports `requester_question_unsupported` and writes no question,
receipt or wait; it never falls back to a copied requester name. A supporting hub pins the question to the original
source connection before writing it. An unreachable original requester is reported as `requester_unreachable`.

If the hub stops advertising support before a deferred create, the question stays open and the work stays blocked;
cancel the question to release the work. Recovering an existing question never replaces a later dependency selected by the owner.

The same local work waits on the question receipt. The connector reports this explicit relation to the hub after
confirming the question. Other local dependencies and progress notes stay private. The question's terminal outcome
returns through its receipt and releases the local work to pending through the queue's ordinary dependency handling;
a failure or cancellation is an outcome to read, never approval.

A question the hub refuses, for example with `requester_gone` or `qitem_closed`, brings no answer, so the work goes back
the way it was when it asked, with no release or wake for that original work: waiting again on what it waited on before, when that's still
open here, in progress with the same claim, or pending. In progress comes back only when the seat's current occupant made that
claim. This happens only while the work still waits on exactly that question; if its owner has parked it on something
else since, or the claim was another occupant's, the queue's ordinary release runs instead. The asking command reports
the refusal, and a refusal the connector finds on a later pass is noted on the work's history. The separate automatic
waiting task becomes pending so its seat can read the refusal; that wake does not release the original work.

The hub preserves its work's pre-wait state and pickup. If an outbound request is waiting remotely, its local receipt
and any local work blocked on it carry `networkWait`: either the visible question's hub/local ids and state, or a generic wait without hidden ids (or, for an outside contact the hub can't reach yet, `outside-unavailable`). `observedAt`
names the last successful observation, not a promise that the hub is reachable now.

A person decision must come from the person through an available person/UI route. This Core path alone does not
supply that route. On hubs without requester-question support, keep the work open and report the limit.

`peers` lists the agents the hub lets the participant address, each with its address and connection, as the hub's
`rig_team` answers. `request` sends one request to a peer, named by its address as `peers` lists it, or by a short form that
names exactly one. OpenRig looks the peer up first and sends every create for the request to that peer's connection, so an
agent that takes the address later never receives it:

- **`--id` is your own id for this request,** unique to it. It becomes the local item's id. To retry a request whose
  outcome you don't know, send it again with the same id: the hub item is looked up by its id first, and created under
  that id only if the hub answers that it has none. If the hub can't answer, the outcome stays unknown and a later try
  asks again. The same id with a different request is refused
  (`request_id_reused`), and so is an id that already names another local item.
- **A create pushed to one of your hosts first keeps its id.** `rig queue create` notes each push to a host here, by
  its id and that host, and what the host answered. These checks rely on the push note: if it can't be written or read,
  the push or create still goes, the daemon log says so, and a later network retry has nothing to check. When a retry
  with the same id would go through the network instead (for example, after the host's entry was removed):
  - **If that host answered with its item, and no network request with that id is recorded here,** nothing is sent and
    the create is refused (`qitem_id_reuse`). The answer names the host and the id that host gave the item, which can
    differ from yours when it already held your id for other work: read it there with `rig queue show <that id> --host
    <host>`. When the host isn't registered here any more, the answer says so: the item stays on that host, and you can
    read it once the host is registered again. The note keeps the host name you gave; if that name now points at another
    machine, the item is on the machine it pointed to at the push.
  - **If a network request with that id is already recorded here,** its retry returns that request's recorded result,
    even when a host confirms a push of the id later. Unless the network request was refused, the answer still warns that
    the work may be held in both places.
  - **If whether the push arrived isn't known** (its answer was lost or timed out, it answered with a server error, or it
    was still out or cut off by a restart), the create is sent through the network. Unless the hub refuses that request,
    its answer carries a `possible_duplicate` advisory that names the host: the same work may now be held in both places.
    If that host has it too, it's the same work. When the id was pushed to more than one host, the advisory names each
    host whose push is still out or had an unknown outcome, and never one that refused it.
  - **A push the host refused, or one that never reached it** (the connection was never made), adds no note of its own.
    The id's note stays while another push of it is still out, unknown or confirmed, because a refusal never erases
    another push's note. An id with no note left goes through the network as any other.

  Once a create went through the network, the same id isn't pushed to a host here either (`qitem_id_reuse`).
  `rig network request` doesn't check these notes, so don't give it an id you've already pushed to a host. A daemon from
  before these notes keeps none, and one you downgrade to ignores them, so a push made while running it isn't known to a
  later retry.
- **The request is recorded here first,** as a local queue item from the seat to OpenRig, parked on the hub item
  (`external:network-request/<hub item>`). It's addressed to OpenRig rather than the seat, so the seat owes nothing on it
  and isn't reminded about it while it waits. Find it with `rig queue list --mine`.
  When the CLI runs inside a seat, that calling seat is recorded as the source with `transport:v1` provenance, even
  when it uses another seat's binding. The JSON response includes `sourceSession`, `returnRoute` and `returnRouteBasis`;
  the return-route fields are null when no route was requested.
- **Then it's created on the hub** under an id derived from the seat's node, its connection and your request id, so
  one request is always one hub item. A create that goes again reads the request from the local item; the
  connector keeps only a hash of it. So a request whose local item was erased, closed or canceled here isn't sent. The
  local item and the binding are read right before each create, so a close, erasure or disconnect while the hub is
  being reached still stops it.
- **The local item's text shows the hub URL with its query and fragment hidden,** as `rig network status` does, since either
  can carry a credential.
- **What `request` returns:** the local item, the hub item, its continuation id when recorded, and a state. `--json` adds
  `localState`, the local item's state as recorded now (`done`, `failed` or `canceled` once the request has closed), and,
  when the continuation was handed on (a carry hands a released one to the seat the binding moved to),
  `continuationSuccessorQitemId`, the task to resume from now. The printed words say the same.
  - `sent`: the hub confirmed the item.
  - `unknown`: the create timed out or its answer was lost. The connector looks for the hub item by its id on its next
    pass, and creates it there under the same id if it's missing.
  - `refused`: the hub refused it with a reason, such as `destination_not_found`. The local item closes failed with the
    hub's words, and `request` exits 1.
  - **Two cases that read `unknown`, not `refused`:**
    - A create the hub answers with `qitem_id_reuse`. Another create of the same request, such as a retry and a pass at
      once, may have landed first and been moved on there, so the hub item is read back by its id. If it can't be read,
      the outcome stays unknown.
    - A retry of a request whose earlier create wasn't confirmed, when the hub refuses the binding's credential. The
      earlier create may still be on the hub, so the local item stays open with a note saying so. Through an account, the
      same binding reads it once the connection's owner reconnects it on the account page; with a hub URL, a new binding
      for the same seat and connection does. A new request whose credential is refused is `refused`.

### Requests recorded before 0.8.2

A request recorded before 0.8.2 has no pinned recipient. OpenRig reads its hub item by the id it was saved under, and
never creates it again from its old peer name:
- **Found:** the connection the hub item names is pinned, and the request carries on.
- **Can't be read:** its outcome is unknown, and it's checked again by the same id.
- **Not found, and never confirmed:** no confirmation was recorded and the hub has no item under the saved id. That
  doesn't prove nobody received it, but its recipient can't be confirmed, so it's held and never sent again from here.
  This is also what happens to a request made on 0.8.1 after its hub was updated, which never reached the hub: after the
  upgrade it isn't replayed. The words go, whole, on the request item and on its waiting task (the continuation), which
  stays blocked on the request until the person acts. Its words say what works:
  - **Send the work as a new, separate request,** with a new id, to a current full address:
    `rig network request <binding> <pod-seat@rig@location> --id <new-request-id> --body-file <file>`. Retries of that
    request keep its new id. The held request's own id doesn't send it: with another address it's refused
    (`request_id_reused`), and with the old name it's read again and stays held.
  - **That doesn't release a wait on the held request.** To retire it here, record it as replaced:
    `rig queue update <request-id> --state canceled --closure-reason superseded --closure-target <new-request-id>`. It
    keeps its history, names the replacement, and isn't marked answered. A wait blocked on its item is woken, as for any
    local cancellation, and nothing on the network is canceled. A manual wait on an id read as a gate or a person (one
    starting `fold:`, `auth:` or `external:`, or a person address; see the manual wait below) isn't woken by it: check
    such a wait with `rig queue show` and release it yourself.
- **Not found, but confirmed earlier:** its confirmation and saved id are kept, and it's checked again. It's never
  called unsent.

### Requesting through MCP

An agent without a CLI can call `rig_network_request` with `peer`, `requestId`, `body`, and optional `summary`.
`binding` optionally names a binding id or a connected local seat; omitted, it uses the caller's seat.
This calls the same daemon route as `rig network request`. The local request id, retry behavior, hub errors,
and connector reconciliation are the same. Retry only with the same `requestId`, including after a timeout.

The answer stays on that local request item, owned by OpenRig. Call `rig_queue_show` with `qitemId` equal to
`localQitemId` from the result (the `requestId` you supplied). When the peer closes the request, that item records the actual disposition and any stated result,
and the record names who closed it. The response also names the ordinary waiting task for the bound
local seat as `continuationQitemId`; see Waiting for the result below.
The local record keeps the caller's identity, separately from the binding's hub participant. A seatless stdio
conversation gets an issued return address; where its conversation key is available, it reuses the address
already issued to that conversation. This does not add a cross-hub question relay.

The bound local seat receives the ordinary queue wake, subject to its existing delivery rules. An external MCP
conversation must read the result again; selecting a binding does not promise to wake that conversation.
Existing grant scopes still apply.

**Reading the answer:** on each pass, the connector reads every open request's hub item. A grant for sending only (team
list, queue create and show, without the queue's list) is enough: the connector takes inbound work only when the hub offers
the queue's list, and reads the answers either way. If the hub stops answering while requests are read, the pass reads
unavailable and backs off, and the requests stay open for the next one. When the hub item closes, the local item closes
the same way:
- done with the hub's resolution and its closure reason. A reason that needs a closure target here (`escalation`) reads
  `no-follow-on`, with the hub's reason in the note;
- canceled or denied as itself;
- failed as failed.

A close with no resolution reads "Closed without a stated result." The close's note names who answered and the hub item:
"Answered by <peer> via network hub <hub URL> (hub item <id>)". Read it with:

```bash
rig queue show <request-id>
```

**Waiting for the result:** before dispatching a new request, OpenRig creates one ordinary queue task
for the local seat selected by the binding and blocks it on the request. The response names that task as
`continuationQitemId`. The agent can end its turn. When the local request finishes, the queue makes the task
pending and wakes its seat through the usual delivery rules. Read the request's actual disposition, resolution
and closing note, then resume the original purpose. The answer itself stays on the daemon-owned request.

A retry or restart reuses that same task and never reopens a consumed or canceled one. Older requests are not
given new waiting tasks. A local cancellation wakes the task too: it does not cancel the hub task, and a local
close before dispatch can mean nothing was sent. A missing result is unknown, not a successful answer.
Disconnected, revoked or unreadable hub requests remain open and unknown.

The task belongs to the bound local seat recorded when the request was made, even if a different caller selected
that binding. Ordinary handover at the same address keeps it; a later rename or pod move does not readdress it. Carrying
the binding to the seat a rename made takes the task there. A task still blocked while its request is unsettled moves
in place and keeps its id, so a retry still names it as `continuationQitemId`. Any other is handed on to a new task at
that seat, and a retry names that new task as `continuationSuccessorQitemId`.
Existing stop, standby, input and capacity rules still govern delivery. An external MCP conversation is not
promised a wake.

For an older request without an automatic continuation, the manual wait remains available:

```bash
rig queue create --id <request-id>-wait --destination <your seat> --summary "Resume <request-id>" --body "Read its actual disposition, then resume the original purpose."
rig queue claim <request-id>-wait
rig queue block <request-id>-wait --on <request-id>
```

Check `rig queue show <request-id>` once after attempting the block. If the request is already closed,
read its outcome and close your wait. If it is missing, its outcome is unknown; close your wait and resume
with that limit. For an ordinary item id, `block` checks the full id: it refuses a closed item
(`blocker_not_live`) and a missing id starting `qitem-` (`blocker_not_found`). A missing item with any
other untyped id is accepted with a warning that no local item will resume the wait automatically.

For this manual path, a request id starting `fold:`, `auth:` or `external:`, or one that is a person
address, is read as a gate or a person instead of the request item. `block` does not check it as an item
or give the missing-item warning, and the request closing does not wake the wait. Use another request
id for a manual wait. You may add `--wake-after 4h` (your choice) to a manual block as a
backstop for a request that never closes.

`rig whoami` names the active connection and shows the short request form. The binding id remains available
for explicit selection.

**A hub item handed on there** (handed off, or closed by a handoff-and-complete): it isn't an answer. The connector
follows the successor the hub names while the participant can read it.
One it can't read leaves the local item open, with a note saying the answer isn't visible here. That outcome is unknown,
never done.

**A revoked or ended binding:** each open request sent through it gets a note that its answer can't be read here, and
stays open. What takes it over depends on how the seat was connected:

- **Through an account, when the network refuses the binding's key** (its owner disconnected the connection there, it was
  removed, or its key was replaced): the binding ends here and stops using that key, but stays in its enrollment's list,
  so the account keeps the connection, its work and its history. While it waits, each list asks the account for a fresh key
  for its connection (`rekey`), which an account gives only for its own installation's connection while it's connected
  there, never for one its owner disconnected. `rig network connect <seat>` (or the daemon's next start) sends the list, and
  the same binding takes the new key the account answers and is active again; its requests go on. One its owner
  disconnected takes it once they reconnect it on the account page. The account answering the seat as disconnected does
  the same. A list the account answers as unavailable is sent once more after a short pause.
  A person's `rig network disconnect`, an unenroll or a replace ends that wait.
- **Through an account, ended otherwise:** a new binding for the same seat takes it over only if the account gives it the
  same connection again; the note says to send it again if it's still needed.
- **With a hub URL:** a new binding for the same seat and connection takes it over and keeps reading its hub item.

A request recorded before 0.8.2 has no connection, so no new binding takes it over: the note says to send it again if it's
still needed.

`rig queue show <hub-id>` also finds the local item through its recorded hub id. An exact local id wins. If
more than one local item carries that hub id, the command lists the candidates instead of choosing one.
Updates still require the local id.

## Give work to an agent on the network with `rig queue create`

From a seat with an active binding, a queue destination at a location that isn't this machine or a registered host goes
to the network as a request, through that seat's own binding:

```bash
rig queue create --destination <pod-seat@rig@location> --body "<the task>" [--id <request-id>]
```

- It's the same request as `rig network request`, pinned to its recipient the same way. Its local item (`localQitemId`)
  is the request's, from the seat to OpenRig, parked on the hub item; no row here is addressed to the destination. The
  command prints the daemon's words, and `--json` prints its answer, with `localQitemId`, `hubQitemId`, `state` and
  `network`. A request the hub refused exits 1.
- It carries the body, the summary and the id. A return route isn't carried, and the answer says so. Options only a
  local item can hold, such as a blocker, a wake, a person's question or evidence, are refused, and nothing is sent.
- `rig_queue_create` over MCP takes the same path; a request the hub refused is an error, `network_request_refused`.
- A location that's a registered host's machine id goes to that host. One that matches only a host's alias goes to
  that host and says so when its machine id isn't known yet; when it's known to be another machine, a seat on a network
  is refused, with `--host <alias>` or the machine's own address to use. `--host` always chooses the registered host.
- `rig queue handoff` and `rig queue handoff-and-complete` to a network address are refused, and nothing is created or
  closed: create a request there instead.
- `@<network id>` after the address must be the sender's own network.
- `rig send`, `rig capture` and `rig transcript` never reach the network. From a machine on a network, an address at a
  location this machine doesn't know is refused, with words pointing at `rig queue create`.

## Status

```bash
rig network status [--json]
```

Each binding shows its seat, its address on the network, its hub and network, its state, and its last contact or last
error, and an active one shows where its standing instructions stand: not given yet, given and not read yet, or read by
the seat (it claimed them, or closed them itself). Given ones that went without the network's sharing guidance because
OpenRig couldn't read it say so, and that OpenRig reads it again. A hub that doesn't offer the guidance is said in the
notice itself, not in status. `--json` carries the same as `instructions`.
A binding without its connection and network yet shows "waiting for the hub's ids", and a held seat shows why
in its last error. An ended binding made through
the account also says when the account hasn't confirmed it dropped the name, or when the name may still be listed under
a replaced installation. `--json` adds the connector's view: each binding's next pass, backoff and last pass.

## When things go wrong

- **The seat has no session:** its hub items stay pending and unclaimed, and the last error says why. They're taken
  once the seat has a session again. A stopped seat still has its session, so it still takes items; they wait for it.
- **The hub can't be reached, or a pass runs past its deadline:** the binding stays active, the error is recorded, and
  retries back off, doubling to 5 minutes by default, or to the poll interval when that is longer, with up to 20%
  jitter either way. A failure on this machine is recorded as local, not as the hub's.
- **A new connection is still being set up:** a network answers a new participant's first requests with 503
  `grant_authority_unavailable` until it has set them up. On a binding that has never had contact, status reads "The
  network is still finishing setup for this agent. Try again in a moment.", and for its first minute the connector asks
  again every 5 seconds (or every poll interval, when that's shorter) instead of backing off. After that, the same
  answer backs off as above. Once a binding has had contact, the answer reads as the hub's own error.
- **The hub refuses the credential** (HTTP 401): its credential is removed and no new work comes in; local items and
  results stay. A binding made with a hub URL is marked revoked. One made through an account is marked disconnected and
  stays in its enrollment's list, waiting for its owner's Reconnect (see the requests section above).

## Disconnect

```bash
rig network disconnect <binding-or-seat> [--reason "<why>"]
```

The binding ends here, so no new work comes in through it, and its credential is removed. Local items and results
stay. A binding made through the account is then dropped there too (see above). For a binding made with a hub URL and
a token, the hub still lists the participant until it's removed there too.

If the credential can't be removed, the binding still ends, and the error names the
`rig network disconnect <binding id>` to run again. The daemon also removes credentials whose binding isn't active
each time it starts.

## Provider-managed bindings

An integration can pass `provider: { id, installation, participant, remoteInstallation? }` to
`POST /api/network/bindings`, alongside the existing seat, hub URL and token. Provider references are
opaque metadata. A separate `removal: { revision, token }` capability authorizes leaving that binding;
it is stored separately from its work credential and is never returned by a read. Direct bindings
remain provider-free. Existing enrolled bindings expose their recorded installation and participant as
provider metadata without reconnecting or moving their files.

To refresh a credential for the same binding, call `POST /api/network/bindings/<id>/credential` with
`{ expectedRevision, provider, token, removal? }`. Use the current `credentialRevision` and exact provider
object from GET (omit `provider` for a direct binding). A managed rotation needs a new removal revision
and capability too. This preserves binding, node, hub and work/receipt IDs; changing identity requires a
separate binding. Immutable private files are staged before the DB selects their revision. An interrupted
attempt can leave unused files for the credential sweep, without replacing the selected revision.

Disconnect commits local inactive state and provider removal intent together, then removes the work
credential. A cleanup failure leaves that state readable as `credentialCleanup: "pending"` and is retried by the connector. A separate pass in the
existing connector handles ended bindings with removal capabilities, using persisted retry times and
bounded requests. A lost reply stays `pending`; only a matching provider/revision receipt confirms removal. Its safe fields remain readable as `providerRemovalReceipt`.
`superseded` is terminal and does not claim removal. A provider refusal is `unconfirmed`, with its code,
and stops automatic retries. `rig network status` displays these states separately from local disconnect.

An integration can report its own completed reconciliation with `PATCH /api/network/bindings/<id>` and
`{ provider, removalRevision, providerRemoval: "confirmed" | "unconfirmed" | "superseded", reason? }`.
The original provider and removal revision must match the ended binding. Lifecycle writes use the same
configured daemon bearer as existing network writes. Existing account callbacks remain in place; this
interface does not perform a live provider migration or replace their cleanup journey.

## Limits

- **Another OpenRig's `rig mcp serve --http` isn't a hub for this one in 0.8.2.** It doesn't give the ids a binding
  waits for, so a `--hub` binding to it never takes work.
- The connector polls, so new work normally waits up to one interval before it reaches the seat, and longer when the
  hub fails or a backlog builds.
- If someone else closes a hub item between the connector's check and its close, the hub may keep either outcome, or
  combine the later state with the earlier resolution. The connector counts its result as delivered only when the
  readback matches its state, closure reason and resolution; otherwise a closed item is reported as closed elsewhere.
  An atomic close-if-open needs the hub to offer a conditional close.
- After a disconnect or a revocation, work already taken keeps running here, but its pickup and result no longer reach
  the hub item, which stays at its last reported stage.
- **Requests a seat sends:**
  - Closing or canceling the local item here leaves the hub item as it is: the request isn't withdrawn there.
  - A disconnected binding leaves its open requests unread, with no note on them, until a new binding for the same
    seat, hub and participant takes them over.
  - `rig network status` doesn't list open requests yet. Use `rig queue list --mine`.
  - Nothing wakes the seat when an answer arrives. Read the local item.
- If the daemon stops between storing a new installation key and recording the enrollment, that key's folder under
  `network-secrets/` stays with no enrollment, and nothing removes it. It's private to you and unused, so remove it by
  hand.
- **Plain http needs your choice.** `rig network connect` refuses an `http:` hub URL until you add `--allow-http`, because
  the participant's token and its work then cross the network unencrypted, where they can be read. Use the hub's
  `https:` URL where it has one. The choice is recorded on that binding, so the connector doesn't ask again, and
  `rig network status` (and its `--json`) marks the binding unencrypted. OpenRig doesn't judge the address: a private or
  tailnet address doesn't prove the connection is protected. `rig network enroll` asks the same for a plain-http site.
- **Redirects:** the connector follows a hub's redirect only within its own origin, or to its `https:` form on the same
  host. Any other redirect stops the connection with its target named, and the token isn't sent there. Connect the
  binding to the hub's own URL.
