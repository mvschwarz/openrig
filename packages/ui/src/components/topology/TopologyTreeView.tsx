// V1 attempt-3 Phase 3 — Topology tree per topology-tree.md L13–L29 + SC-9 + SC-11b.
//
// host > rig > pod > seat. Multi-host envelope: V1 has only one host
// node ("localhost") above all rigs; V2 adds remote host registration.
//
// V1 polish slice Phase 5.1 P5.1-2 + DRIFT P5.1-D2: SeatLeaf details
// icon (P5-1) RETIRED at V1 polish. Graph node
// click + tree click + table row click all navigate to the canonical
// /topology/seat/$rigId/$logicalId center page. The drawer-as-seat-
// detail mode is gone; SeatDetailTrigger primitive deleted.
//
// P5.1-2 second part — auto-expand: when the route is on a seat URL,
// expand the matching rig + pod branches automatically so the user
// sees where the agent lives in the tree. Implemented via
// useRouterState pathname parsing inside RigBranch + PodBranch.

import { useEffect, useState, type ReactNode } from "react";
import { Link, useRouterState } from "@tanstack/react-router";
import { Archive, ChevronDown, ChevronRight, Globe } from "lucide-react";
import { cn, safeDecodeURIComponent } from "../../lib/utils.js";
import { useRigSummary } from "../../hooks/useRigSummary.js";
import { useArchivedRigs } from "../../hooks/useArchivedRigs.js";
import { useNodeInventory } from "../../hooks/useNodeInventory.js";
import { useSettings } from "../../hooks/useSettings.js";
import { useHosts, useSelectHost } from "../../hooks/useHosts.js";
import { LOCAL_HOST_ID } from "../../lib/host-param.js";
import { displayPodName, inferPodName } from "../../lib/display-name.js";
import { RuntimeMark } from "../graphics/RuntimeMark.js";

export function parseActiveTopologyContext(pathname: string): {
  rigId: string | null;
  podName: string | null;
  logicalId: string | null;
} {
  // /topology/seat/$rigId/$logicalId
  const seatMatch = pathname.match(/^\/topology\/seat\/([^/]+)\/(.+)$/);
  if (seatMatch) {
    const rigId = safeDecodeURIComponent(seatMatch[1]!);
    const logicalId = safeDecodeURIComponent(seatMatch[2]!);
    const podName = inferPodName(logicalId) ?? "default";
    return { rigId, podName, logicalId };
  }
  // /topology/pod/$rigId/$podName
  const podMatch = pathname.match(/^\/topology\/pod\/([^/]+)\/([^/]+)$/);
  if (podMatch) {
    return {
      rigId: safeDecodeURIComponent(podMatch[1]!),
      podName: safeDecodeURIComponent(podMatch[2]!),
      logicalId: null,
    };
  }
  // /topology/rig/$rigId
  const rigMatch = pathname.match(/^\/topology\/rig\/([^/]+)$/);
  if (rigMatch) {
    return { rigId: safeDecodeURIComponent(rigMatch[1]!), podName: null, logicalId: null };
  }
  return { rigId: null, podName: null, logicalId: null };
}

/** Parse the active topology pathname for the seat-scope rigId+logicalId
 *  and (when on a rig/pod URL) the active rigId / podName. Used for
 *  auto-expand of the matching branches. */
function useActiveTopologyContext(): {
  rigId: string | null;
  podName: string | null;
  logicalId: string | null;
} {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  return parseActiveTopologyContext(pathname);
}

function SeatLeaf({ rigId, logicalId, label, runtime, isActive }: {
  rigId: string;
  logicalId: string;
  label: string;
  runtime?: string | null;
  isActive: boolean;
}) {
  return (
    <li className="px-2 py-0.5 hover:bg-surface-low">
      <Link
        to="/topology/seat/$rigId/$logicalId"
        params={{ rigId, logicalId: encodeURIComponent(logicalId) }}
        data-testid={`topology-seat-${rigId}-${logicalId}`}
        data-active={isActive}
        className={cn(
          "flex w-full min-w-0 items-center gap-1.5 font-mono text-xs",
          isActive
            ? "text-on-surface font-bold"
            : "text-on-surface hover:text-on-surface",
        )}
      >
        <RuntimeMark runtime={runtime} size="xs" />
        <span className="truncate">{label}</span>
      </Link>
    </li>
  );
}

function PodBranch({ rigId, podName, seats, activeRigId, activePodName, activeLogicalId }: {
  rigId: string;
  podName: string;
  seats: Array<{ logicalId: string; label: string; runtime?: string | null }>;
  activeRigId: string | null;
  activePodName: string | null;
  activeLogicalId: string | null;
}) {
  const [open, setOpen] = useState(false);
  // P5.1-2 auto-expand: when current route is on this pod (via pod URL
  // OR via a seat URL whose pod resolves to this pod), force-expand.
  const shouldAutoExpand =
    activeRigId === rigId && activePodName === podName;
  useEffect(() => {
    if (shouldAutoExpand && !open) setOpen(true);
  }, [shouldAutoExpand, open]);
  return (
    <li data-testid={`topology-pod-${rigId}-${podName}`}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="w-full flex items-center gap-1 px-2 py-0.5 hover:bg-surface-low text-left"
      >
        {open ? <ChevronDown className="h-3 w-3 text-on-surface-variant" /> : <ChevronRight className="h-3 w-3 text-on-surface-variant" />}
        <Link
          to="/topology/pod/$rigId/$podName"
          params={{ rigId, podName }}
          onClick={(e) => e.stopPropagation()}
          className="font-mono text-[11px] text-on-surface flex-1 truncate hover:underline"
        >
          {displayPodName(podName)}
        </Link>
        <span className="font-mono text-[9px] text-on-surface-variant">{seats.length}</span>
      </button>
      {open ? (
        <ul className="ml-4 border-l border-outline-variant">
          {seats.map((s) => (
            <SeatLeaf
              key={s.logicalId}
              rigId={rigId}
              logicalId={s.logicalId}
              label={s.label}
              runtime={s.runtime}
              isActive={activeRigId === rigId && activeLogicalId === s.logicalId}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function RigBranch({ rigId, rigName, activeRigId, activePodName, activeLogicalId }: {
  rigId: string;
  rigName: string;
  activeRigId: string | null;
  activePodName: string | null;
  activeLogicalId: string | null;
}) {
  // P5.1-2 auto-expand: when the active route lives in this rig (rig
  // scope URL OR pod/seat scope URL whose rigId matches), force-expand.
  const shouldAutoExpand = activeRigId === rigId;
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (shouldAutoExpand && !open) setOpen(true);
  }, [shouldAutoExpand, open]);
  // When auto-expanded, fetch nodes eagerly so the pod tree resolves
  // even if user lands on a deep URL without manually expanding the rig.
  const eagerFetch = open || shouldAutoExpand;
  const { data: nodes } = useNodeInventory(eagerFetch ? rigId : null);
  const podsMap = new Map<string, Array<{ logicalId: string; label: string; runtime?: string | null }>>();
  for (const n of nodes ?? []) {
    const pod = inferPodName(n.logicalId) ?? "default";
    if (!podsMap.has(pod)) podsMap.set(pod, []);
    podsMap.get(pod)!.push({
      logicalId: n.logicalId,
      label: n.canonicalSessionName ?? n.logicalId,
      runtime: n.runtime,
    });
  }
  const pods = Array.from(podsMap.entries());

  return (
    <li data-testid={`topology-rig-${rigId}`}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="w-full flex items-center gap-1 px-2 py-1 hover:bg-surface-low text-left"
      >
        {open ? <ChevronDown className="h-3 w-3 text-on-surface-variant" /> : <ChevronRight className="h-3 w-3 text-on-surface-variant" />}
        <Link
          to="/topology/rig/$rigId"
          params={{ rigId }}
          onClick={(e) => e.stopPropagation()}
          className="font-mono text-[11px] uppercase text-on-surface flex-1 truncate hover:underline"
        >
          {rigName}
        </Link>
      </button>
      {open ? (
        <ul className="ml-4 border-l border-outline-variant">
          {pods.length === 0 ? (
            <li className="px-2 py-1 font-mono text-[10px] text-on-surface-variant italic">
              Loading…
            </li>
          ) : (
            pods.map(([pod, seats]) => (
              <PodBranch
                key={pod}
                rigId={rigId}
                podName={pod}
                seats={seats}
                activeRigId={activeRigId}
                activePodName={activePodName}
                activeLogicalId={activeLogicalId}
              />
            ))
          )}
        </ul>
      ) : null}
    </li>
  );
}

// OPR.0.3.3.19 - the per-host "Archive" section. Archived rigs are hidden from
// the default tree above; this collapsible section (default collapsed) lists
// them so they stay discoverable + reversible. Fetch is LAZY: the archived-only
// query only fires once the section is expanded, so a collapsed archive costs
// nothing (mirrors the lazy per-rig graph fan-out elsewhere in the tree).
function ArchiveSection({ activeRigId, activePodName, activeLogicalId }: {
  activeRigId: string | null;
  activePodName: string | null;
  activeLogicalId: string | null;
}) {
  const [open, setOpen] = useState(false);
  const { data: archived } = useArchivedRigs({ enabled: open });
  const count = archived?.length ?? 0;

  return (
    <li data-testid="topology-archive-section">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="w-full flex items-center gap-1 px-2 py-1 hover:bg-surface-low text-left"
      >
        {open ? <ChevronDown className="h-3 w-3 text-on-surface-variant" /> : <ChevronRight className="h-3 w-3 text-on-surface-variant" />}
        <Archive className="h-3 w-3 text-on-surface-variant" />
        <span className="font-mono text-[11px] uppercase text-on-surface-variant flex-1">Archive</span>
        {open ? <span className="font-mono text-[9px] text-on-surface-variant">{count}</span> : null}
      </button>
      {open ? (
        <ul className="ml-5">
          {count === 0 ? (
            <li className="px-2 py-1 font-mono text-[10px] text-on-surface-variant italic">
              No archived rigs.
            </li>
          ) : (
            archived!.map((r) => (
              <RigBranch
                key={r.id}
                rigId={r.id}
                rigName={r.name}
                activeRigId={activeRigId}
                activePodName={activePodName}
                activeLogicalId={activeLogicalId}
              />
            ))
          )}
        </ul>
      ) : null}
    </li>
  );
}

// OPR.0.4.6.MH2 FR-1 — one host node in the enumerated host level. The
// SELECTED host is the expanded one (expand = select: one selection
// retargets every read screen, so exactly one host's workspace is on
// screen at a time — indicator + tree + data move together). Collapsed
// hosts render as rows; clicking one writes the selection through the
// same one write path as the CLI. Honest v1 deviation from the twin
// frames (recorded in the plan log): collapsed hosts carry NO rig-count
// badge — counting an unselected host's rigs would need per-host fan-out
// reads, which is MH-5 fleet altitude, not single-selected-host
// read-through.
function HostBranch({ hostId, label, chip, isSelected, isLocal, onSelect, rigs, rigsError, rigsLoading, children }: {
  hostId: string;
  label: string;
  chip: string | null;
  isSelected: boolean;
  isLocal: boolean;
  onSelect: () => void;
  rigs: Array<{ id: string; name: string }> | undefined;
  rigsError: string | null;
  rigsLoading: boolean;
  children?: ReactNode;
}) {
  return (
    <li data-testid={isLocal ? "topology-host-localhost" : `topology-host-${hostId}`} data-selected={isSelected}>
      <button
        type="button"
        onClick={onSelect}
        className="w-full flex items-center gap-1 px-2 py-1 hover:bg-surface-low text-left"
      >
        {isSelected ? <ChevronDown className="h-3 w-3 text-on-surface-variant" /> : <ChevronRight className="h-3 w-3 text-on-surface-variant" />}
        <Globe className="h-3 w-3 text-on-surface-variant" />
        {isSelected ? (
          <Link
            to="/topology"
            onClick={(e) => e.stopPropagation()}
            className="font-mono text-[11px] uppercase text-on-surface flex-1 truncate hover:underline"
          >
            {label}
          </Link>
        ) : (
          <span className="font-mono text-[11px] uppercase text-on-surface flex-1 truncate">{label}</span>
        )}
        {chip ? (
          <span
            data-testid={`topology-host-chip-${hostId}`}
            className={cn(
              "font-mono text-[9px] uppercase tracking-[0.12em]",
              chip === "viewing" ? "bg-inverse-surface px-1 text-background" : "text-on-surface-variant",
            )}
          >
            {chip}
          </span>
        ) : null}
        {isSelected ? (
          <span className="font-mono text-[9px] text-on-surface-variant">{rigs?.length ?? 0}</span>
        ) : null}
      </button>
      {isSelected ? (
        <ul className="ml-5">
          {rigsError ? (
            // FR-6 — the honest inline unreachable note (fr6-unreachable
            // tree leg): what happened + where the retry lives.
            <li
              data-testid={`topology-host-error-${hostId}`}
              className="px-2 py-1 font-mono text-[10px] text-error"
            >
              Host unreachable — its rigs can&apos;t be listed. See the page for retry.
            </li>
          ) : rigsLoading && (rigs === undefined || rigs.length === 0) ? (
            <li className="px-2 py-1 font-mono text-[10px] text-on-surface-variant italic">
              Pulling {label}&apos;s workspace…
            </li>
          ) : (
            children
          )}
        </ul>
      ) : null}
    </li>
  );
}

export function TopologyTreeView() {
  const { data: rigs, error: rigsQueryError, isFetching: rigsFetching } = useRigSummary();
  const { data: hostsData } = useHosts();
  const selectHost = useSelectHost();
  // OPR.0.4.6.MH1 FR-4: the own-host display name (one stored name, every
  // surface reads it). Default/unset renders "localhost" exactly as today.
  const { data: settingsData } = useSettings();
  const ownHostNameRaw = (settingsData?.settings?.["host.name" as never] as { value?: unknown } | undefined)?.value;
  const ownHostName = typeof ownHostNameRaw === "string" && ownHostNameRaw.trim() !== "" ? ownHostNameRaw : "localhost";
  // P5.1-2 auto-expand: pull active route context once at the tree root
  // and thread down through RigBranch + PodBranch.
  const { rigId: activeRigId, podName: activePodName, logicalId: activeLogicalId } =
    useActiveTopologyContext();

  const selected = hostsData?.selected ?? LOCAL_HOST_ID;
  const remoteHosts = hostsData?.hosts ?? [];
  const rigList = rigs ?? [];

  const rigTree = (
    <>
      {rigList.length > 0 ? (
        rigList.map((r) => (
          <RigBranch
            key={r.id}
            rigId={r.id}
            rigName={r.name}
            activeRigId={activeRigId}
            activePodName={activePodName}
            activeLogicalId={activeLogicalId}
          />
        ))
      ) : (
        <li className="px-2 py-1 font-mono text-[10px] text-on-surface-variant italic">
          No rigs.
        </li>
      )}
      {/* OPR.0.3.3.19 - archived rigs nest under the LOCAL host only: the
          archived-rigs read is not on the MH-2 read allowlist, so a remote
          host's archive is honestly absent rather than silently local. */}
      {selected === LOCAL_HOST_ID ? (
        <ArchiveSection
          activeRigId={activeRigId}
          activePodName={activePodName}
          activeLogicalId={activeLogicalId}
        />
      ) : null}
    </>
  );

  return (
    <div data-testid="topology-tree-view" className="flex-1 overflow-y-auto py-2">
      <ul>
        <HostBranch
          hostId={LOCAL_HOST_ID}
          label={ownHostName}
          // Zero-regression: with an empty registry the local node renders
          // chip-less, exactly as today; the LOCAL/viewing chips appear only
          // once the host level is real (registry non-empty).
          chip={remoteHosts.length === 0 ? null : selected === LOCAL_HOST_ID ? "viewing" : "local"}
          isSelected={selected === LOCAL_HOST_ID}
          isLocal
          onSelect={() => {
            if (selected !== LOCAL_HOST_ID) selectHost.mutate({ hostId: LOCAL_HOST_ID });
          }}
          rigs={rigList}
          rigsError={null}
          rigsLoading={rigsFetching}
        >
          {rigTree}
        </HostBranch>
        {remoteHosts.map((h) => (
          <HostBranch
            key={h.id}
            hostId={h.id}
            label={h.id}
            chip={selected === h.id ? "viewing" : h.status === "unreachable" ? "unreachable" : null}
            isSelected={selected === h.id}
            isLocal={false}
            onSelect={() => {
              if (selected !== h.id) selectHost.mutate({ hostId: h.id });
            }}
            rigs={rigList}
            rigsError={selected === h.id && rigsQueryError ? String((rigsQueryError as Error).message ?? rigsQueryError) : null}
            rigsLoading={rigsFetching}
          >
            {rigTree}
          </HostBranch>
        ))}
      </ul>
    </div>
  );
}
