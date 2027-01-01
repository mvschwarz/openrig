---
kind: as-built
title: UI Shell, Routing, Drawer System
status: active
topics: [observability]
domains: [engineering-advisor, product-advisor]
applies-when: |
  Need to know how the UI shell (AppShell rail / Explorer / center workspace /
  drawer / preview stack) is assembled, the actual route tree the shipped UI
  mounts, or how the shared detail drawer and event consumption work.
siblings: [topology.md, project-and-for-you.md, library-specs-and-design-system.md]
prerequisite-reads: [../README.md]
last-verified-against-source: d4dd47ed506966bbea252753e1039dbd66223540
last-updated: 2026-12-25
---

# UI Shell, Routing, Drawer System

The `@openrig/ui` package is the shell-first, route-first, primitive-driven
operator surface. Brand/visual rules live in `docs/DESIGN.md` (pointer from
`library-specs-and-design-system.md`); this module is how the shell is
assembled and what routes it mounts.

> Verified against source at `d4dd47ed`; package version 0.7.1. UI
> footprint is **312** source files (`packages/ui/src`, `.ts`+`.tsx`,
> non-test; 304 at the previous stamp `e8f0ab34`). The web UI is in
> maintenance mode (`docs/reference/developing.md`).
>
> Since 0.8.0 this package is the **classic UI**. When Studio (`packages/studio`) is packaged, the
> daemon's address opens Studio; when it isn't (a source checkout, say), other pages on the daemon's
> address redirect to the same page under `/classic/` (`packages/daemon/src/server.ts:1205`–`1206`).
> The classic UI is served under `/classic/` only to a request whose TCP peer is loopback and that
> carries no forwarding header (`Forwarded`, `X-Forwarded-For`, `X-Forwarded-Host`,
> `X-Forwarded-Proto`, `X-Real-IP` or `Via`; `fromThisComputer`,
> `packages/daemon/src/routes/require-sender-identity.ts:307`–`311`). A proxy or tunnel on the daemon's
> computer that adds none, such as an SSH port forward, makes a request from elsewhere look local, and
> the classic UI opens through it. The migration guide asks operators not to let other people reach the daemon that way
> (`docs/reference/classic-ui-migration.md`, "It opens only on that computer"). `rig ui open --classic`
> opens it.

## 1. Package shape

UI package: `packages/ui`. Primary implementation areas:

- `src/routes.tsx` — TanStack Router route tree.
- `src/App.tsx`, `src/main.tsx` — app root (`ThemeProvider`, the router).
- `src/components/AppShell.tsx` — global shell: maintenance notice, rail,
  Explorer, drawer, preview stack.
- `src/components/ui/` — reusable vellum + base UI primitives.
- `src/components/graphics/RuntimeMark.tsx` — runtime/tool/actor marks.
- `src/components/topology/` — graph/table/terminal topology surfaces.
- `src/components/project/`, `for-you/`, `dashboard/`, `feed/` —
  observability surfaces.
- `src/components/review/`, `workflow/` — review altitudes (`/agents`,
  `/fleet`) and workflow pages.
- `src/components/specs/` — Library / skills / plugins surfaces.
- `src/components/{preview,markdown,drawer-viewers}/` — viewers.
- `src/hooks/`, `src/lib/` — route data hooks, classifiers, formatters,
  layout/brand helpers.

## 2. Shell model

The root route wraps `AppShell` in `QueryClientProvider` and
`DaemonHealthProvider` (`routes.tsx:81-91`). `main.tsx` mounts
`ThemeProvider` around `App`, which renders the router. `AppShell` renders a
dismissible `UiMaintenanceNotice` (`components/UiMaintenanceNotice.tsx`;
localStorage key `openrig.uiMaintenanceNoticeDismissed`) above the top bar.

`AppShell.tsx` lays a 48px icon rail + a route-aware Explorer sidebar +
center workspace + shared right drawer + preview stack + topology overlay
provider + shared drawer-selection / discovery-placement / specs-workspace
contexts. The top bar's right slot holds `HostIndicator` and
`ThemeSelector`. When the shared event connection is down, a "Live updates
unavailable…" status line shows. Switching the selected host clears the
discovery placement (`useClearPlacementOnHostSwitch`). Below the `lg`
breakpoint a 3-slot `MobileBottomNav` (For You / Project / Topology) also
shows.

The rail destinations (`AppShell.tsx` `RAIL_ICONS`) are exactly six
destination icons plus Advisor/Operator entries:

- Dashboard `/` (`rail-dashboard`)
- Topology `/topology` (`rail-topology`)
- For You `/for-you` (`rail-for-you`)
- Project `/project` (`rail-project`)
- Library `/specs` (`rail-specs`)
- Settings `/settings` (`rail-settings`)

The Explorer is contextual: its tree changes with the current destination
rather than acting as a generic file browser.

## 3. Route model

> The route table below is derived from `packages/ui/src/routes.tsx` at
> `d4dd47ed` (606 lines). The router is created with `basepath: APP_BASE`
> (`routes.tsx:600`, from `lib/app-path.ts`), so in a browser every path below
> is under `/classic/` (for example `/classic/topology`). Each line number is the route's
> `createRoute(` line. The exported route tree is assembled at
> `routes.tsx:540` (`export const routeTree = rootRoute.addChildren([`);
> it holds 54 routes.
>
> `/mission-control` and `/progress` are **redirect stubs**, not
> destination routes, and there is **no `/markdown` route** (markdown is
> rendered by the `MarkdownViewer` component). There is a real `/files`
> route.

### Primary destination routes

| Path | Component | Notes |
|---|---|---|
| `/` | Dashboard (`indexRoute` `routes.tsx:97`) | rail destination |
| `/topology` | host topology (`:107`) | + rig/pod/seat scopes (see `topology.md`) |
| `/topology/rig/$rigId` | rig scope (`:113`) | |
| `/topology/pod/$rigId/$podName` | pod scope (`:119`) | |
| `/topology/seat/$rigId/$logicalId` | seat scope (`:125`) | live node details |
| `/for-you` | attention feed (`:131`) | rail destination |
| `/project` | workspace project scope (`:137`) | rail destination |
| `/project/mission/$missionId` | mission scope (`:143`) | |
| `/project/slice/$sliceId` | slice scope (`:149`) | |
| `/specs` | Library (`:203`) | rail destination |
| `/specs/applications` | applications section (`:209`) | |
| `/specs/skills` | skills index (`:217`) | |
| `/specs/skills/$skillToken` | skill viewer (`:223`) | defaults to `SKILL.md` |
| `/specs/skills/$skillToken/file/$fileToken` | skill file viewer (`:232`) | |
| `/specs/plugins` | plugins index (`:243`) | 0.3.1 (see `library-specs…`) |
| `/plugins/$pluginId` | plugin detail (`:258`) | 0.3.1 |
| `/specs/$specKind/$specName` | generic spec → library redirect (`:270`) | |
| `/files` | Files workspace (`:249`) | |
| `/settings` | settings center (`:279`) | rail destination |
| `/settings/policies` | Policies (`:289`) | Claude-compaction form |
| `/settings/log` | Log (`:294`) | 4-item Settings explorer |
| `/settings/status` | Status (`:299`) | |
| `/search` | audit/history view (`:305`) | |

### Zoom-addressed routes (no rail entry)

Reached from other views and deep links, deliberately not on the rail:

| Path | Component | Notes |
|---|---|---|
| `/agents` | `RigAgentsPage` (`:160`) | rig review altitude; separate from legacy `/agents/validate` |
| `/fleet` | `FleetPage` (`:172`) | fleet attention altitude above host |
| `/workflows` | `WorkflowsPage` (`:182`) | |
| `/workflow/instance/$instanceId` | `WorkflowInstancePage` (`:188`) | optional `?step=<id>` anchor |

### Lab routes (design experiments)

`/lab/project-graphics-preview` (`:311`), `/lab/card-previews` (`:319`),
`/lab/vellum-lab` (`:329`), `/lab/vellum-bg/{a-large,b-small,c-allover}`
(`:340`–`:350`). The vellum-lab + vellum-bg routes are the 0.3.1 vellum
brand-system experiment surface (the `dashboard/vellum/*` system is 0.3.1).

### Legacy / compatibility routes

`/rigs/$rigId` (`:375`), `/rigs/$rigId/nodes/$logicalId` (`:381`),
`/import` (`:390`), `/packages`, `/packages/install`, `/packages/$packageId`
(`:396`–`:408`), `/bootstrap` (`:414`), `/agents/validate` (`:420`),
`/specs/rig` + `/specs/agent` review (`:429`/`:435`),
`/specs/library/$entryId` (`:441`), `/discovery` + `/discovery/inventory`
(`:452`/`:467`), `/bundles/inspect` + `/bundles/install` (`:473`/`:479`).

### Redirect stubs (deleted routes)

`routes.tsx:489`–`:531` mount `<Navigate>` redirects for removed routes —
NOT destination pages: `/context` → `/topology`; `/mission-control` →
`/for-you` (For-You replaces it); `/slices` → `/project`; `/slices/$name` →
`/project/slice/$sliceId` (with `sliceId` set to the name); `/progress` →
`/project`; `/steering` → `/project`. The Mission Control *system* still
exists in the daemon (`../architecture/mission-control.md`); only the old
UI *route* was retired in favour of For-You.

## 4. Drawer and viewer system

`SharedDetailDrawer` is the shared transient detail surface for queue-item
viewer, file viewer (`FileViewer`), subspec preview, and other detail
selections. Drawer triggers carry root/path provenance so the viewer
fetches and renders the correct content; the drawer supports outside-click
dismissal.

Image proof viewing: For-You cards use `ProofImageViewer`
(`components/project/ProofImageViewer.tsx`), which stays inside the shell
layout. The Project Proof tab and the Review surfaces use the full-viewport
`Lightbox` (`components/project/Lightbox.tsx`; mounted in
`project/ProofTab.tsx`, `review/EvidenceOpener.tsx`,
`review/SliceReviewTab.tsx`).

Skill detail (`components/specs/SkillDetailPage.tsx`) renders its own
two-pane docs browser — a file tree beside a viewer — and draws content
with `MarkdownViewer` (`.md`/`.mdx`) or `SyntaxHighlight` (other text). It
does not use `FileViewer`, which only the shared drawer renders.

## 5. Event and activity consumption

UI event consumption is centralized through one shared `/api/events`
connection (`lib/topology-events.ts`) so related surfaces avoid duplicate
SSE connections. Current consumers: For You feed hydration, topology
activity rings + hot-potato movement, the activity feed/system surfaces,
and rig event surfaces. That connection carries stored events only:
`view.changed` is delivered on the live view streams (`/api/views/sse`) and
is not stored, so it no longer appears in the activity feed, as a For You
observation card or in the telemetry export (entries stored by older
versions still replay until the opt-in events retention removes them: `retention.events_days` is 0
by default, which keeps every event; set to a positive number of days while `retention.enabled` is on
(its default), the daily sweep deletes `view.changed` rows older than that; `pruneEvents` and
`PRUNABLE_EVENT_TYPES` in `packages/daemon/src/domain/queue-retention.ts`). `useGlobalEvents` reports whether that connection
is up and refetches review, slice and mission data on reconnect and on
`proof.*` events. Reduced-motion preference is honoured for pulse/packet
animation. (Daemon SSE surfaces: `/api/events`, `/api/stream/watch`,
`/api/queue/watch` —
[`../architecture/architecture-rules-and-event-system.md`](../architecture/architecture-rules-and-event-system.md)
§2, "Emission and delivery".)

## See also

- `topology.md` — graph/table/terminal topology surface.
- `project-and-for-you.md` — project observability + For-You feed.
- `library-specs-and-design-system.md` — Library/specs + DESIGN.md pointer.
- Source roots: `packages/ui/src/routes.tsx`,
  `packages/ui/src/components/AppShell.tsx`.
