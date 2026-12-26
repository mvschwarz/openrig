# Moving from the classic UI to Studio

OpenRig 0.8.0 serves Studio, a web page for your agents and their work, and makes it the page the daemon's address
opens. OpenRig's older React web UI, now called the classic UI, still ships in 0.8.0 at an address of its own, and is
in maintenance mode. This page is for you if you use the classic UI, open it from another computer, or run a fork of
OpenRig that changes it.

## What moved

- **The daemon's address opens Studio.** On the computer that runs the daemon, `http://127.0.0.1:7433` (or your
  `daemon.port`) takes you to Studio, and `rig ui open` opens it. Other pages on the daemon's address go to Studio
  too, or to the same page under `/classic/` when no Studio is packaged with this install.
- **The classic UI has its own address:** `http://127.0.0.1:<daemon port>/classic/`. `rig ui open --classic` opens
  it, and takes `--print` and `--json` like `rig ui open`.
- **It opens only on that computer.** The daemon serves the classic UI only to a browser on the same computer,
  connecting over loopback (`127.0.0.1` or `::1`): the same computer reached by its LAN or tailnet address gets a
  403 too. It decides by the connection, not by the host name in the address. A request that comes through a proxy adding a
  forwarding header (such as `X-Forwarded-For` or `Forwarded`) counts as coming from another computer. A proxy or
  tunnel on this computer that adds none, such as an SSH port forward, makes a request from elsewhere look local, and
  the classic UI opens through it, so don't let other people reach the daemon that way. From another computer:
  - `/classic/` answers 403: "The classic UI is available only on this computer: open
    http://127.0.0.1:<port>/classic/ there."
  - other pages answer 404: "OpenRig's web UI isn't served on this address. Open Studio from this computer, or
    through your Tailscale Serve address."
  - `rig ui open --classic`, pointed at a daemon on another computer, says "The classic UI is served only on the
    daemon's own computer. Run `rig ui open --classic` there." and exits 1.
- **Your settings stay.** `ui.enabled` keeps its meaning: it turns Studio and the classic UI on or off together. It
  now defaults to `true`, and a value you set yourself is kept. The daemon's port and the other `ui.*` settings don't
  change.

## If you opened the classic UI from another computer

That stops in 0.8.0: the classic UI is for the daemon's own computer only. Use Studio from the other computer
instead, in one of two ways:

- forward Studio's port over SSH (`rig ui open --json` gives Studio's address);
- put Tailscale Serve in front of Studio, on a tailnet whose members you trust.

[Local Studio](studio-local-install.md) says how, and who can use Studio through each.

## If you run a fork that changes the classic UI

In 0.8.0 the classic UI's source, in `packages/ui`, changes only in the base path it's served under, `/classic/`. That
path is set in `packages/ui/vite.config.ts` (`base: "/classic/"`), `packages/ui/src/lib/app-path.ts` and the router's
base path in `packages/ui/src/routes.tsx`, and six components wrap their links in `appPath()` (`BundleInspector.tsx`,
`mission-control/components/CompactStatusRow.tsx`, and `review/FleetBand.tsx`, `FleetPage.tsx`,
`MissionReviewTab.tsx` and `RigAgentsPage.tsx`). Merging 0.8.0 into your fork should give small conflicts only there.
After the merge:

1. Build and install your fork the way you do today.
2. Open the classic UI's address above on the computer that runs the daemon. The daemon serves your build there, and
   still adds the terminal token to its page, as before.

## Rebuilding your changes in Studio

The classic UI will be removed in a later release (see below), so plan where each of your changes goes. You build for
Studio with the Studio SDK, the `@openrig/studio` npm package, at the exact version OpenRig pins (`0.9.0-pre.6`). A change
can become a Studio app, or a surface in Studio.

Until a change is rebuilt, keep running your fork at the classic UI's address.

## When the classic UI goes away

The previous web UI, now the classic UI, stays available on this machine at `/classic` for now; its removal will be
announced ahead of a later minor release. Until then, your settings and your fork keep working.
