# A door in front of Studio

By default, the Studio that OpenRig runs on your computer answers only this computer: whoever reaches its loopback
port is its owner. A **door** lets you put your own admission in front of it, such as a sign-in, so you can reach it
through a tunnel or a proxy at an address of your own.

A door is one ES module that follows the Studio SDK's **server hooks** contract (`contract/server-hooks.md` in the
`@openrig/studio` package). OpenRig loads the same module in both Studio processes:

- **the UI host** (`server/host.mjs`), which serves Studio's pages and API and forwards the apps to the SDK;
- **the SDK** (`tools/studio.mjs`), which runs the apps, as its `STUDIO_SERVER_HOOKS`. With a `localSocket` and an
  `agentPort` (below), the SDK's hooks are OpenRig's agent hooks, which load your door inside them (see **Agents and the
  apps**).

So one module decides every person's request and WebSocket upgrade on both.

## Turning it on

Write an environment file and point OpenRig at it:

```sh
rig config set studio.environment_file /absolute/path/studio-environment.json
```

```json
{
  "door": "/absolute/path/door.mjs",
  "port": 24440,
  "origins": ["https://studio.example.net"]
}
```

| Key | What it does |
|---|---|
| `door` | Required. The absolute path of the door module. It must be a regular file the daemon's user can read (links are resolved); anything else keeps Studio off. Its owner and modes only warn, once, and Studio runs: a module another user (not root) owns, one every user can write, or one in a folder every user can write (not a sticky one). Keep it owned by root or the daemon's user and not writable by others. |
| `port` | Optional. A stable loopback port for the UI, from 1024 to 65535: the endpoint your tunnel or proxy points at. Without it OpenRig chooses a port, saves it and keeps it while it's free, but moves it if it's taken; a declared port never moves, and if it's taken Studio stays off and says so. Studio still listens on 127.0.0.1 only. |
| `origins` | Optional. The https addresses people open Studio at, each exactly `https://host` or `https://host:port`. Studio accepts them as Host and Origin. |
| `previews` | Optional. The UI's preview slots, a list of 1 to 8: each a port from 1024 to 65535, or { port, origin } with the https origin a preview on that slot is reached at (your door's own name for it, through your tunnel). They're the loopback listeners Studio opens your team's running dev servers on, one per open preview, each on its own origin. Without it they're the UI port +41 to +44. |
| `account`, `machinePage`, `network` | Optional. Passed into the UI's config as the UI reads them. |
| `signOut` | Optional. Where your door signs a person out: a path on Studio's own address (`"/…"`, never `"//…"`) or an https URL. With it, the account menu offers **Sign out** (see below). Without it, there is no Sign out. One written any other way (`http://`, `https:` without `//`, a relative path, a user name in it) is left out with a warning at start, and Studio still starts. |
| `invite` | Optional. Where people are invited: an https URL or a path on Studio's own address. With it, the account menu offers **Invite people**, and People's Invite people opens it too. One that isn't either is left out with a warning at start, and Studio still starts. |
| `doorTimeoutMs` | Optional. How long your door may take to decide a request, in milliseconds: a whole number from 500 to 30000. Without it, 2000 (see **Fail closed** below). Any other value is left out with a warning, and Studio starts with 2000. |
| `pressDuties` | Optional. `false` turns off this Studio's own Press duties (its scheduled posts and front page). Set it on a Studio whose Press duties another Studio on the same machine performs, so the posts aren't made twice. Without it, or `true`, this Studio performs them as usual. Any other value is left out with a warning, as if it weren't there. |
| `localSocket` | Optional. Studio's local socket, for scripts on this computer (see **The local socket and the agent port** below): an absolute path of at most 103 bytes, with no control characters, inside the home folder of the user OpenRig runs as. Studio makes the socket's folder (its parent must exist) or checks it: a real folder that user owns, mode 0700, with no folder above it writable by another user. The socket itself is 0600. |
| `agentPort` | Optional, and only with `localSocket`. A loopback port from 1024 to 65535 where an agent on this computer opens the link `rig studio open` gave it. Never the UI's `port` or one of its `previews`; Studio's own ports are chosen around it. |

Other keys are ignored, with one log line each. OpenRig reads and checks the file every time it starts Studio. If the
file can't be read, isn't JSON, names no door, or fails any check, **Studio stays off** and its status says why. It
never starts without the door it was given. Unset the setting to go back to the local Studio.

A `studio.json` that names `serverHooks` is accepted only when it names this same door; any other keeps Studio off.

### Admit only people you'd trust with OpenRig's user

Someone your door admits can type into an agent's terminal, or ask an agent, and agents work as the same user OpenRig runs as. So
they can change anything that user can, including the door module, its environment file and the `studio.environment_file` setting
that names them, and the change takes effect at Studio's next start. Studio doesn't refuse edits to these files in Files, because
that would protect nothing. Keep both files outside every folder Studio shows and out of the agents' working folders, owned by root
and not writable by OpenRig's user, so they aren't changed by accident. But admit only people you'd trust with OpenRig's user on
this computer.

## Writing a door

The default export is `install(ctx)`, which may be async. It returns admission:

```js
export default async function install(ctx) {
  return {
    describe: "my sign-in",
    admission: {
      async http(req, res, next) {
        const person = await whoIs(req.headers.cookie);
        if (person) return next({ person: person.id, email: person.email, exp: person.expiresAtSeconds });
        res.writeHead(302, { location: "/sign-in" });
        res.end();
      },
      async upgrade(req, socket, head, next) {
        const person = await whoIs(req.headers.cookie);
        if (person) return next({ person: person.id, email: person.email, exp: person.expiresAtSeconds });
        socket.end("HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n");
      },
    },
    close() {},
    cookies: ["my_session"],   // optional: your sign-in cookies' names (see Previews behind a door)
  };
}
```

- **Admit** by calling `next(principal)` with an object. `next()` or `next(null)` admits no one: `403`.
- **Refuse or redirect** by answering yourself: write the response (a `302` to your sign-in, a `401`) or end the socket.
- **Fail closed.** If admission throws, rejects, or neither admits nor answers within 2 seconds (or the environment file's
  `doorTimeoutMs`), the request gets `503` and the upgrade a `503` and a closed socket. Nothing is served on a failure. The
  bound is the UI host's, the public entry; on the SDK's own loopback port a door that never answers leaves that request
  waiting.
- **Every request** goes through admission, static files and API included, with these exceptions. `GET`/`HEAD /healthz`
  is answered first, because a supervisor must always be able to ask. Requests on the local socket and the agent socket
  (below) skip it. An agent's drive, focus or annotation request (`rig studio drive`, `focus` and `annotate`) that this
  machine's OpenRig carries, with the key it gave Studio at start, is taken before the door: your door never sees it or
  the key. When the apps' agent socket is set up (`agentAppsSocket`, with a local socket and an agent port), Studio passes it to
  the apps there with the seat OpenRig checked, so it reaches the app behind a door too. Without one, Studio answers that
  this machine has no apps for an agent to open, and passes nothing on. It is still refused when a Funnel relayed it or
  while the machine is exposed.
- **Cookies and renewal are yours.** Studio keeps no session of its own. Headers you set on `res` before calling
  `next` stay on the answer the UI host sends, so set or renew your cookie there.
- **Check that a change came from your own pages.** Server hooks replace the SDK's loopback gate, so a door that admits
  by cookie makes its own `Origin` check for changes and upgrades, as the contract says. The UI host also accepts
  changes only from its own origins.

### The principal

The principal is the contract's, `{ email?, workspace?, access?, exp?, session?, sessions? }`, plus an optional `person`.

- **`person`** is who acts: the id of a person registered with OpenRig on this machine (`rig gateway human`), as the
  people list shows it. Your door maps its own sign-in to that id. In the UI host, every write is made as that person.
- **`email`** is for log lines. It names who acts only when no `person` is given and a registered person carries that
  email.
- **A principal that names no registered person** is admitted but has no person of its own. Its writes never go as the
  machine's configured person, and never as the person picked in Viewing as (that pick is a view). A Restart or Remove
  names no one, and a message to one of this machine's agents isn't sent until the person is registered. Where a write
  must be recorded as someone, it goes as the person it's for (an answer to a Needs you item, "for" that person), or
  else as the machine's unattributed person, `human@host` (a message to an agent on a paired machine, for one), with
  the principal's `email` recorded beside it as who acted. A person your door has just registered acts as themselves
  within a few seconds.
- **`exp`** (seconds since the epoch) closes the principal's open live connections when it passes, with close code
  `4001` and the reason `sign-in expired` (except a preview's, below).
- **`sessions`** `{ register(session, onClose) -> unregister }` lets your door end a live connection when a sign-in
  ends: call `onClose({ code, reason })`. The connection gets a close frame with that code (`4000`-`4999`; any other
  is sent as `4000`) and reason (printable ASCII, at most 120 characters; none, or one that can't be read, is sent as
  `session ended`). Every later request is asked again, so a door that starts refusing refuses the next one too. A
  preview's slot is the exception (below).
- **How a connection closes:** from the moment it is closed (at `exp`, or your `onClose`), nothing more the browser
  sends reaches the app or agent behind it; the UI host still reads the browser's bytes so it can take its close and
  hang-up, and drops them. The UI host passes a socket's bytes through as they come, so it sends the close frame between
  two of the frames it is passing on, then ends the connection. A frame under way with more than 64 KiB still to come
  isn't waited for. Within 2 seconds of the close, if the frame under way hasn't finished or the browser hasn't hung up
  after the close frame, the connection is dropped (without a close frame, if none went yet). A connection whose upgrade
  hasn't been answered yet is closed outright, since there is no WebSocket to close.
- **Live's event stream** (`/api/live/stream`, the long answer that tells an open Work, Needs you or Live page when
  work moves) is held the same way: at `exp`, or your `onClose`, the answer ends. The page's stream then asks again,
  and your door answers that request as it answers any other.

While your sign-in's issuer can't be reached, a door that checks each sign-in with it may keep admitting a person it
last saw signed in, until the principal's `exp`. So a sign-out, or a removal by the machine's owner, that happens during
the outage takes effect only when the issuer answers again or the pass expires, whichever comes first. If you need a
removal to reach running machines without the issuer, arrange that separately.

### Who is viewing

Behind a door, Studio shows the person it admitted, never the computer's owner. The account menu names them by the principal's
`email`, else by the name OpenRig has for the registered person the principal names (`person`, or the registered person with that
email). `GET /api/studio/info` answers `me: { name, email }` for them (either may be `null`), and `door: true`. Without a door, `me`
is `{ name }`, this computer's owner, as before.

### Sign out and Invite people

Both appear only behind a door, and only when the environment file names them.

- **Sign out** on a path, or an https URL at Studio's own address: the page sends a `POST` there from its own origin (the browser
  sends the page's `Origin`; check it), without following a redirect, then opens `/`, which your door now answers with its sign-in.
  If the `POST` fails (a network error, or a status of 400 or more), the menu says "Signing out didn't finish. Try again." and stays.
  **Sign out** on an https URL at another address: the page opens it, and your page there signs the person out.
- **Invite people** is a link to the address given.

### When a sign-in ends while a page is open

The page reads your door's answers to what it asks:

- **Signed out.** A refusal the UI host marks `x-openrig-refused: door` with `401` or `403` (your door admitted no one), or a `401`
  your door answers itself with JSON `{ "ok": false, "why": "Sign in…" }` (or a `403` with that JSON and `x-openrig-front-door:
  closed`, as a door that checks each sign-in with its issuer answers once the person signed out elsewhere), shows a band on every page: "You've been signed out of
  this Studio. Sign in to answer anything here." with **Sign in**, which opens the same page again so your door can sign the person in
  and bring them back. An answer the person had just written is kept: Needs you says it wasn't sent ("You've been signed out, so your
  answer wasn't sent. It's still here. Sign in, then press Decide again.", and the same for a reply's Send), and its button reads
  "Sign in to send" until the person is signed in again. The next good answer clears all of this. A `503` (your door not answering in
  time) isn't read as signed out.
- **Renew.** A `403` your door answers with `x-openrig-front-door: renew`, or a live connection it closes with code `4005`, reloads the
  page once, so a top-level visit goes back through your door, which can sign the person in again without asking. The page reloads at
  most once in 30 seconds, so a renew that doesn't work never loops; nothing refused is sent again.

A Studio with no door never sees these answers, so it never shows any of this.

### In each process

`install(ctx)` runs once in each process. `ctx` has `env`, `config` (the Studio's `studio.json`), `studioDir`,
`runtimeDir`, `surfaces()`, `log(line)`, `route(req, res, url, principal)` and
`upgradeRoute(req, socket, head, principal)`. In the UI host `surfaces()` lists nothing, and the rest of what
`install` returns (`transformShell`, `place`, `onHealth`, `child`) is used by the SDK only.

The UI host forwards the apps' requests and sockets to the SDK on loopback. Those reach your door a second time with a
loopback `Host` and the browser's `Origin`, `Cookie`, `Authorization` and `x-openrig-signin` (a signed pass a sign-in proxy in front of
the machine adds), so decide by the credentials, not the
`Host`. A `Set-Cookie` from the SDK's answer isn't passed on; set cookies from the UI host's call.

### Previews behind a door

Apps lists your team's running dev servers under Previews and opens each on its own origin, a preview slot. The list and
the way into a preview go through your door like every other request. The slot listeners don't: a slot lets a browser in
only with a two-minute ticket that Studio gives an admitted person when they open the preview, which the slot swaps for
its own cookie. That cookie ends at the principal's `exp`, and lasts at most 12 hours (12 hours when there's no `exp`).
A sign-out, or your `onClose`, before then doesn't end it, and a preview's open live connections aren't closed at `exp`:
ending a preview at a sign-out would need a list of ended sign-ins that the slots check, which isn't built. Slots listen on
127.0.0.1 only. A preview opens at the slot's own https origin when the environment file
gives one (your door's name for it, which your tunnel brings to the slot's port), else at the slot's loopback address or
the owner's Tailscale Serve address for its port. From one of your `origins` with none of those, Apps says that previews
open only on the computer that runs them.

A browser sends one host name's cookies to every port on it, so when a slot shares a host name with your door (the owner's
Serve name, say), your sign-in cookie reaches the slot too. List its names in `cookies` (up to 32): a preview's app is never
sent a cookie of those names, and its own cookie of one of them never reaches the browser, so it can't take, overwrite or clear
yours. Cloudflare Access's and oauth2-proxy's cookies are kept back the same way without being listed. A slot also refuses
service workers. Each preview's listener and browser origin stay bound to its worktree across reopen, restart and settings changes.
An origin is never reassigned to another preview. Removed worktrees retire their origins; their ports remain reserved in the
preview data folder's `preview-origins.json` (`data/studio-ui` for a managed Studio). Clearing storage on a first entry does not stop an already live document; separation comes
from the durable origin binding, not from clearing storage.

Each worktree is shared once with the shown command and reopens on that configured route. Core only reads the owner's configured
Serve routes. Apps shows the command for the particular preview that needs sharing; an unshared preview does not stop an
already-shared preview from opening.

The standalone UI's `previews.range` may select `{ "from": 1024, "to": 65535 }` (the default machine port range). The existing
`previews.slots` are preferred initial ports and configured remote faces, not a limit on the number of previews. Only free ports
inside the range are allocated; exhaustion says that no free port is available. A port already owned by a preview is retained
when the range changes; it is never silently given to another worktree.

A slot passes the app's own request on as it came: `Authorization` and every header it doesn't name reach the dev server.
So don't put a proxy that adds a credential (a sign-in header, a token) in front of a slot's origin: the preview's app, which
is your team's code, would receive it.

### The local socket and the agent port

Agents and scripts running on this computer have no sign-in of their own. Behind a door, two listeners let them reach Studio
without one. Both are only for a Studio behind a door: the environment file always names one, and a Studio config
(`studio-ui.json`) that names a `localSocket` without a `door` doesn't start. Without a door, Studio's own port already answers
only this computer, so there's no sign-in to skip.

- **The local socket** (`localSocket`). Only processes on this computer running as the user OpenRig runs as can reach it: the
  socket is 0600, in a folder that is 0700. So its requests and live connections skip your door. They come with no principal, so
  they act as no person, as a principal that names no registered person does (above). The digests skill's scripts read and write
  Studio here, since your door answers Studio's TCP port.
- **Agents don't name themselves on the local socket.** A request there that names a seat (`x-openrig-session`) is refused.
  An agent has one way in, the same for driving, focusing, annotating and opening an app (`rig studio drive|focus|annotate|open`):
  this computer's OpenRig, which carries the request to Studio with the key it gave Studio at start and the seat it names (Studio
  checks that seat is running on this computer). That request reaches Studio's `/api/studio/agent-write/…` past your door, because
  the key shows it came through OpenRig, but never one a Funnel relayed, or any while this computer is exposed. Behind a door,
  Studio carries drive, focus and annotations to the apps over the agent socket below. `rig studio open <app>` is taken only from
  a client on this computer, and returns a link to one of the apps on the agent port,
  usable once within a minute, when this Studio serves its apps to an agent (a door, a local socket, an agent port and the apps
  runtime; see **Agents and the apps**). Otherwise it says there are no apps to open.
- **The agent port** (`agentPort`) listens on 127.0.0.1 only and answers only at `127.0.0.1:<agentPort>`. Any process on this
  computer can reach a loopback port, another user's included, so the port serves nothing without a link: opening one sets an
  HttpOnly, SameSite=Strict session cookie for 127.0.0.1, good for 30 minutes. Like OpenRig's own seat-named requests, a link is
  given to a client on this computer that names a running seat; it isn't a sign-in.

### Agents and the apps

With a `localSocket` and an `agentPort`, an agent on this computer opens the apps (Files, Writing) as itself, through a link
`rig studio open` gave it on the agent port. Your door still decides every person's request; agents never pass through it.
Who the agent is comes from the seat OpenRig names, checked running here, as for `rig studio drive` and `focus`. The agent socket below is
only the UI host's internal hop to the apps runtime behind a door, not a second way of proving an agent.

- **How it's wired.** OpenRig gives the SDK its own hooks module, `server/agent-hooks.mjs`, as `STUDIO_SERVER_HOOKS`, with
  your door's path in `OPENRIG_STUDIO_DOOR`. It loads your door with the same `ctx` and passes on everything your door returns:
  its admission, `describe`, `transformShell`, `place`, `onHealth` and `child`. Its `close` closes the agent socket, then calls
  yours. People's requests are decided exactly as without it.
- **The agent socket.** The agent hooks also listen on one more unix socket, `apps-agent.sock` beside the local socket, in the
  same 0700 folder (`apps-agent-2.sock` when the local socket already has that name). The socket is 0600. It has no TCP
  listener.
- **Who can reach it.** Only processes on this computer running as the user OpenRig runs as: the socket is 0600 in a folder
  that is 0700, owned by that user, under its home, with no folder above it writable by another user. Of those, only the UI
  host sends on it, and only for a seat it has checked with OpenRig as running on this computer.
- **What an app sees.** The principal `{ access: "agent", agent: "<member@rig>" }`, and the request header
  `x-openrig-identity: {"agent":"<member@rig>"}`, written from the checked seat alone. An agent is attributed as itself, by its
  seat, never as a person or as the computer's owner. The apps runtime and providers are told to read that header
  (`OPENRIG_STUDIO_IDENTITY_HEADER=x-openrig-identity`, added to your door's own `child.env`), and any `x-openrig-identity` a
  person's request carries is dropped before your door sees it, so only this socket or your door writes one.
- **What it keeps out.** A person or process on another computer, and any other user on this one, can't open the socket, so they
  can't be taken for an agent. Everything from outside the computer reaches the apps through the UI's port and your door, as
  before.
- **What it refuses.** A request with no seat, more than one, or one that isn't exactly `member@rig` gets `403` and reaches no
  app. Every header but plain request metadata is dropped, so a cookie, `Authorization`, a sign-in pass or an identity header sent
  on the socket never reaches an app. WebSocket upgrades are refused: the apps an agent opens use plain requests, and the
  terminals stay a person's.
- **When it's off.** Without a `localSocket` or an `agentPort`, the SDK loads your door directly, as before. It also does when
  the Studio's `studio.json` names your door as `serverHooks` (the SDK reads that first), or when the agent socket's path would be
  too long for a socket; OpenRig's log says why. If the agent socket's folder fails its check when the SDK starts, the SDK runs on
  with your door alone and its log says why. In each case agents find no apps to open, and people are unaffected.

### No shell Terminal behind a door

Behind a door the shell Terminal is off: its app isn't listed, and `/terminal/` answers that a shell isn't available
on this machine. Behind server hooks the SDK serves the Terminal only through a terminal socket, which OpenRig doesn't
run. The agents' own terminals are unaffected.
