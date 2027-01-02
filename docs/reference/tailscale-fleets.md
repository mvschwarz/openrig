# Joining your OpenRig machines over Tailscale

This guide is for an agent helping a person put their OpenRig machines on one Tailscale network, a
tailnet, so that one machine's Studio (OpenRig's web app) can show and run the agents on the others. It
takes one machine at a time, and it keeps the way the person reaches each machine today until the new way
works.

The person's own guide is openrig.ai's [Tailscale help page](https://openrig.ai/help/tailscale/). It has
the access rules to paste into Tailscale and the tags they use, and it says what linking a machine
allows. This page uses the same tag names. It adds what an agent needs for servers: what to check before
a machine joins, the cases where a plain join would break something, how to check the result, and the
way back.

## What has been tried, and what hasn't

The steps for servers come from a real move of Linux servers onto one tailnet, with Tailscale 1.98 and
1.106. Three servers joined, and each answered OpenRig's health check from another device on the tailnet.
All three were reached through Tailscale Serve (step 3):

- a server whose OpenRig listened only on its own loopback address;
- a server already on another tailnet that other things still used;
- a server whose OpenRig runs inside a container.

Not tried yet:
- linking those servers from a Studio over Tailscale, and showing their agents there;
- joining a personal computer, or the machine whose Studio reads the others;
- OpenRig starting to listen on Tailscale by itself (step 3's first way), and the way back below, apart
  from logging a test device out and deleting it.

Steps that haven't been run say so. What OpenRig itself does (where it listens, which names it accepts,
how Studio links) is read from this release's source and command help, not seen in the move.

## Before a machine joins

Find these out first. Each one changes the steps.

- **Which machine reads the others.** It's usually the one whose Studio the person uses, tagged
  `tag:openrig-home` in the access rules.
  - It reaches the others. They don't need to reach it, unless their agents work across machines
    (`rig send --host`).
- **Which tailnet.** Tailscale on a machine is on one tailnet at a time.
  - If the machine is already on a tailnet, ask whether anything still uses that one: an SSH alias,
    another program, or another machine that reads it.
  - If something does, don't run `tailscale up` there with a key for the new tailnet, because that moves
    the machine. Read [A machine already on another tailnet](#a-machine-already-on-another-tailnet) first.
- **How the person reaches the machine today,** usually SSH to its public address.
  - Check that this works without Tailscale before you start.
  - Keep it until the reading machine reaches OpenRig on this one over Tailscale: it's the way back if a
    step goes wrong.
  - Note anything it depends on, such as a firewall rule that admits SSH only from one address.
- **Where OpenRig listens.** On the machine, `rig daemon status` lists the addresses and port the daemon
  listens on, and its bind plan: the addresses it chose to listen on.
  - The port is 7433 unless it was set otherwise. A machine that OpenRig runs for the person (Hosted)
    uses 7470. Use that port, `<port>` below, wherever it applies.
- **Whether OpenRig runs in a container.** If it does, read [OpenRig in a container](#openrig-in-a-container).
- **Whether installing a package restarts services.** On Ubuntu, `apt` runs needrestart after an
  install, and depending on its `restart` setting (under `/etc/needrestart/`) it can restart services,
  ssh among them.
  - On a machine that's in use, check that setting before installing Tailscale, and ask the person
    first if it restarts services on its own.
  - In the real move it was set to list only (`'l'`), so nothing restarted.

## 1. Add the access rules and tags

Follow steps 1 and 2 of the [Tailscale help page](https://openrig.ai/help/tailscale/) before the first
machine joins. The rules define the tags, and a server should get its tag as it joins. The page's tags:

- `tag:openrig-home`: the machine whose Studio the person uses;
- `tag:openrig-machine`: each server it links;
- `tag:openrig-personal`: a personal computer it links, so that only the Studio's machine reaches it.

The reading machine joins like any device (Tailscale's app on a Mac, or step 2 on Linux) and gets its tag
on the admin console's Machines page. That hasn't been tried in the move yet.

- **Why this comes first:** on a tailnet nobody has narrowed, every device reaches every other device.
  And OpenRig asks no password of a device on the tailnet unless the machine has an operator token
  (step 5).
- **Which rules a team picks is its own choice,** not an OpenRig default: its tags, who reads whom, and
  what else it denies. The help page's rules are a starting point.

## 2. Join the server

1. **Generate a key.** In the Tailscale admin console, open Keys and generate an auth key for this one
   server:
   - one-time;
   - tagged `tag:openrig-machine`, or the tag the team chose;
   - Pre-approved, if the tailnet requires approval for new devices.

   A tagged key gives the machine its tag as it joins, with no browser sign-in. The key is a credential.
2. **Put the key in a file only root can read.** That keeps it off command lines, out of logs and off
   the screen. For example, save it to a file such as `./ts-key` on the machine you work from, copy it
   over SSH's input with `ssh <server> 'sudo install -m 600 /dev/stdin /root/ts-key' < ./ts-key`, then
   delete your copy.
3. **Install Tailscale if needed.** Check with `tailscale version`; if it's missing, use Tailscale's
   official packages for the system.
4. **Join, then delete the key file:**
   ```
   sudo tailscale up --auth-key=file:/root/ts-key --hostname=<name> --timeout=60s
   sudo rm /root/ts-key
   ```
   - **`--hostname`** is the machine's name on the tailnet, and the name you link in Studio. Name it
     for what it runs.
   - **`--timeout`** makes the command return instead of waiting forever.
   - **Tags:** with a tagged key you don't need `--advertise-tags`.
   - **DNS:** add `--accept-dns=false` if the server shouldn't take the tailnet's DNS settings, as in
     the real move.
   - **Flags aren't kept between runs,** so a later `tailscale up` needs the same ones again.
5. **Check the join.** `tailscale status` lists the machine with its 100.x address and its name. In the
   real move, each join returned with no prompt.
6. **Check the old way in.** SSH should still work the way it did before.

## 3. Make OpenRig reachable on the tailnet

OpenRig's daemon listens on 127.0.0.1, and on the machine's Tailscale address too, on the same port. A
daemon that was already running when the machine joined checks for the address every 30 seconds and
starts listening on it, without a restart. So after the join, do one of these.

- **Let OpenRig pick up the address.** This wasn't used in the move.
  - Within a minute of the join, `rig daemon status` lists a listener on the 100.x address.
  - Studio's own steps say to restart OpenRig first. That still works, but this release doesn't need it.
  - **If it doesn't,** the machine may be set to keep OpenRig on this machine only. `rig daemon status`
    then shows an explicit bind plan instead of the default. `rig config reset daemon.host` returns it
    to the default (unset `OPENRIG_BIND_HOST` where OpenRig starts, if it's set); then
    `rig daemon restart`.
    - Its agents keep running, but OpenRig's daemon is down for the moment it restarts. On a machine
      that's in use, ask the person first, or use Serve instead.
    - If OpenRig starts at login there (`rig daemon status` says so), run `rig daemon startup on`
      instead of the restart: a restart keeps the settings recorded for starting at login.
      `rig daemon startup on` records the environment of the shell you run it from in place of the one
      recorded before, so run it from a shell that has every variable the daemon needs (its operator token
      and any other settings it starts with), with `OPENRIG_BIND_HOST` unset to return to the default bind.
  - **With Tailscale in userspace-networking mode** (common in containers and some Linux setups), there's
    no Tailscale address for OpenRig to find, and `rig daemon status` shows it listening on loopback only.
    Other devices on the tailnet can still reach that port: Tailscale passes each incoming connection to
    the same port on 127.0.0.1, so OpenRig sees it as coming from the machine itself. The access rules
    decide who gets through. The API's name check still applies, since it reads the name a request was
    sent to.
- **Forward with Tailscale Serve, without restarting OpenRig:**
  ```
  sudo tailscale serve --bg --tcp=7433 tcp://127.0.0.1:<port>
  ```
  - The tailnet port is then 7433, whatever `<port>` is.
  - **What it does:** Tailscale listens on the machine's tailnet address and passes each connection to
    OpenRig's loopback port.
  - **It lasts:** `--bg` keeps it across Tailscale restarts and reboots. `sudo tailscale serve --tcp=7433
    off` removes it.
  - **In the real move,** this served a machine whose OpenRig listened only on loopback, on port 7470.
    OpenRig wasn't touched, and the tailnet port stayed 7433 like the others'.
  - **The access rules** need to allow the port Serve listens on.

Below, `<tailnet port>` is the port OpenRig answers on over the tailnet: `<port>` when OpenRig listens on
the tailnet itself or Tailscale runs in userspace mode, or 7433 through Serve.

## 4. Check it from another machine

**From another device on the tailnet** that the rules let reach this machine, best of all the machine
that will read it:
```
tailscale ping <name>
curl -s http://<name>:<tailnet port>/healthz
```
- **Expect** `"status":"ok"` and the machine's OpenRig id, `selfHostId`.
- **Compare with the machine itself:** on it, `curl -s http://127.0.0.1:<port>/healthz`. The same
  `selfHostId` and `pid` mean you reached that OpenRig and not another.
- **A relayed connection is normal.** `tailscale ping` may say the connection goes through DERP,
  Tailscale's relay. Requests still get through. In the real move two servers went through a relay and
  one connected directly.

**If the checking device runs Tailscale in userspace mode,** it has no network interface for `curl`. Use
`tailscale nc <name> <tailnet port>` instead.
- `nc` closes when its input ends, so hold the input open:
  `(printf 'GET /healthz HTTP/1.0\r\nHost: <name>\r\n\r\n'; sleep 5) | tailscale nc <name> <tailnet port>`.
- Without that, the first try in the real move returned nothing.

**A health check isn't what Studio uses.**
- `/healthz` doesn't check the name a request was sent to. OpenRig's API does: it accepts `localhost`,
  IP addresses, the machine's own name and its own Tailscale name, and names it's told to allow. Any
  other name gets `403` with the code `untrusted_host` ([Browser access](browser-access.md)), unless the
  request carries the machine's operator token. A paired link (step 5) carries it once pairing is done;
  the pairing request itself and a link made with `rig host add` don't.
- Studio and the CLI go through the API. So after linking, run `rig host doctor <id>` on the reading
  machine. It requests `/healthz`, then `/api/ps`, and a refused name shows as
  `/api/ps returned HTTP 403`. This hasn't been run over Tailscale yet.

**A port the rules deny shouldn't answer.** In the real move, SSH on port 22 over the tailnet timed out.
- A timeout alone doesn't prove a rule denied it: nothing may be listening there.
- To know what the rules allow and deny, use the `tests` in the access policy.

## 5. Link it

Not yet run over Tailscale. There are two ways, from the machine that reads the others.

- **From Studio.** On the Agents page, under "Link a computer on Tailscale", type the machine's
  Tailscale name or address and choose Link.
  - With no port typed, Studio tries 7433, then 7470.
  - Studio links by pairing, so the other machine needs three things:
    - **An operator token,** a secret OpenRig's daemon checks on its operator routes.
      `OPENRIG_AUTH_BEARER_TOKEN` must be set in the environment its daemon starts with, and the
      daemon restarted. If OpenRig starts at login there, `rig daemon startup on` from a shell that
      has the token does both; that shell needs the daemon's other settings too, since it replaces the
      environment recorded before. Without it, Studio says the machine "needs an operator token before it
      can be linked". [Writing a daemon client](daemon-http-clients.md) says which routes check it.
      Once it's set, a caller of those routes without it gets 401: a machine's host entry for this one
      made without a token (give it one, `rig host add ... --bearer-file <file>`), and `rig` run from a
      shell without the variable. To remove the token, unset `OPENRIG_AUTH_BEARER_TOKEN` where the daemon
      starts and restart it: an empty value still checks.
    - **One registered person to approve:** a person OpenRig on that machine knows, added with
      `rig gateway human add` (its `--help` has the flags). Without one, Studio says "Nobody on <name>
      is set up to approve a link". When several people are registered there, one must be the default:
      choose one with `rig gateway default <id>` (adding another person doesn't help).
    - **Someone to approve the code.** Studio on the reading machine shows a code. Approve it on the
      other machine, in its Studio or with `rig host approve <code>` in a terminal there. That terminal
      needs the machine's operator token: set `OPENRIG_AUTH_BEARER_TOKEN` there, or pass `--bearer <token>`.
      Without it the approval is refused and nothing is decided.
  - When it's linked, the machine's agents show in Studio's Locations.
- **From the CLI, for a machine without an operator token:**
  `rig host add --id <id> --transport http --url http://<name>:<tailnet port>`, then
  `rig host doctor <id>`.
  - This adds no protection: the reading machine reaches OpenRig there the way any device the access
    rules let through already can.
  - Write the port. Without one, the address means port 80.
  - `rig host add` then prints the setting that shows that machine's items needing attention in this
    machine's Feed; it's off until you set it.
  - `rig host pair http://<name>:<tailnet port>` is the CLI's pairing way; like Studio's, it needs the
    token on the other machine.
- **Either way,** the reading machine gets full control of OpenRig on the linked machine. The help page
  says what that allows. `rig host list` on the reading machine shows each linked machine's `<id>`;
  Studio names it after the first part of the Tailscale name.

## A machine already on another tailnet

In the real move, one server was already on another tailnet. That tailnet carried the existing
connections to that machine's OpenRig, and the address in the person's SSH alias. Joining the server's own Tailscale to the new
tailnet would have cut both. What was done instead keeps the old way in place during the move:

- **A second Tailscale.** It ran as an ordinary user in userspace mode, with its own state and socket,
  and joined the new tailnet. The machine's own Tailscale stayed on the old one. `tailscaled` keeps
  running where it's started, so start it in its own terminal (or as the service below), then run the
  `tailscale --socket` lines in another:
  ```
  tailscaled --tun=userspace-networking --socket=$HOME/.tailscale-second/sock --statedir=$HOME/.tailscale-second/state --port=0
  ```
  ```
  tailscale --socket=$HOME/.tailscale-second/sock up --auth-key=file:<key file> --hostname=<name> --timeout=60s
  tailscale --socket=$HOME/.tailscale-second/sock serve --bg --tcp=7433 tcp://127.0.0.1:<port>
  ```
  - `<key file>` must be readable by that user: step 2's `/root/ts-key` isn't. Copy the key into the
    user's own private file instead (`ssh <server> 'install -D -m 600 /dev/stdin $HOME/.tailscale-second/key' < ./ts-key`),
    and remove it after joining.
  - `<port>` is the port OpenRig listens on there (7433 unless it was set otherwise).
  - A userspace Tailscale makes no network interface, so OpenRig can't listen on its address. It passes
    each connection to the same port on 127.0.0.1 instead (step 3), as the Serve line above also does.
- **Started by hand, it doesn't survive a reboot.** In the real move it became a systemd user service,
  and `sudo loginctl enable-linger <user>` lets that user's services start at boot:
  ```
  [Service]
  ExecStart=/usr/sbin/tailscaled --tun=userspace-networking --socket=%h/.tailscale-second/sock --statedir=%h/.tailscale-second/state --port=0
  Restart=on-failure
  RestartSec=5
  [Install]
  WantedBy=default.target
  ```
  - A restart of that service was checked: it came back as the same device, with its Serve setting.
  - **A reboot wasn't tried.**
- **This keeps the old way; it doesn't replace it.** Afterwards, the existing connections still went over
  the old tailnet.
  - Moving the machine's own Tailscale to the new tailnet, and retiring the old way, is a later step.
    It hasn't been done.
- **OpenRig may refuse the new name for its API.** This hasn't been tried.
  - OpenRig learns its own Tailscale name from the machine's Tailscale interface, which belongs to the
    old tailnet. So a request sent to the new tailnet name can be refused as `untrusted_host` when it
    doesn't carry the machine's operator token: the pairing request, and every request of a link made
    with `rig host add`. A paired link carries the token afterwards, so its name isn't checked again.
  - Link by the new 100.x address, or allow the name on that machine and restart OpenRig.
    `rig config set` replaces the saved list, so read it first (`rig config get daemon.allowed_hosts`)
    and set it again with those names plus the new ones:
    `rig config set daemon.allowed_hosts <saved names>,<name>,<name>.<tailnet>.ts.net`.
    If the daemon starts with `OPENRIG_ALLOWED_HOSTS` set (even empty), that value is used instead of
    the saved list: add the names there.
  - `rig host doctor` shows which you need.

## OpenRig in a container

If OpenRig listens on 127.0.0.1 inside a container, the host has nothing to forward to.

- **The usual way, not tried in the move:** a published port reaches the container's own network address,
  not its loopback, so start the container's OpenRig with `OPENRIG_BIND_HOST=0.0.0.0` and
  `OPENRIG_AUTH_BEARER_TOKEN` set (a bind other than loopback needs the operator token). Publish its port
  on the host's loopback only (`-p 127.0.0.1:7433:7433`), then on the host run
  `sudo tailscale serve --bg --tcp=7433 tcp://127.0.0.1:7433`.
  - Publishing a port means recreating the container.
- **In the real move, the container wasn't recreated, because it was in use.** A systemd socket on the
  host's 127.0.0.1:7433 passed each connection into the container instead.
  - That was a workaround to keep a running container as it was, not a setup to copy.
- **The new name may be refused here too.** OpenRig inside the container doesn't see the host's
  Tailscale, so the name caveat above applies to the pairing request and to a `rig host add` link: link
  by address, or allow the name.

## The way back

Keep the old way in until the reading machine reaches this one over Tailscale. The move recorded these
steps for each server but didn't need them, apart from logging a test device out and deleting it.

**A machine that also runs a second Tailscale for this move** (above) keeps its own Tailscale on the old
tailnet: undo only the second one, with the steps under "A second Tailscale" below. The machine-wide steps
here would act on the machine's own Tailscale (its default socket), stopping its forwarding and the old
tailnet, SSH included.

On a machine whose only Tailscale was added for this move:

- **Stop forwarding:** `sudo tailscale serve --tcp=7433 off`.
- **Leave the tailnet:** `sudo tailscale logout`, or `sudo tailscale down` to pause.
  - Then delete the machine on the admin console's Machines page. In the move, a tagged test device
    stayed listed after logout until it was deleted.
- **Remove Tailscale:** remove the package, then remove Tailscale's package source and signing key if
  you added them.
- **A second Tailscale:** every command names its own socket (`tailscale --socket=$HOME/.tailscale-second/sock ...`),
  so the machine's own Tailscale isn't touched. First turn its Serve off and log it out while it still runs. Then:
  - `systemctl --user disable --now <service>`;
  - remove the service file, then `systemctl --user daemon-reload`;
  - remove its state folder, and delete the device in the admin console.
  - `sudo loginctl disable-linger <user>` undoes linger, after you check that nothing else of that
    user's needs it.
- **OpenRig's settings:** if you changed `daemon.host` or `daemon.allowed_hosts`, set them back and
  restart OpenRig.
- **A link:** `rig host remove <id>` on the reading machine.
