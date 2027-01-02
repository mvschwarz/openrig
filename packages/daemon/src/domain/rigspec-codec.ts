import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { processLimitsToSpec } from "./process-limits.js";
import { serializePoolBlock } from "./seat-pool-spec.js";
import { serializeRigSpecWatchdogs } from "./rigspec-watchdogs.js";
import type {
  RigSpec,
  LegacyRigSpec,
  SessionSourceSpec,
  RigServicesSpec,
  RigServicesWaitTarget,
  RigServicesSurface,
  RigServicesCheckpointHook,
} from "./types.js";

// OPR.0.5.6.23 — the presence-invariant serialization seam for the
// sessionSource union: ONE enumeration of the union's optional ref fields
// drives emission, and the compile-time completeness check below makes a new
// optional field on any union arm a BUILD ERROR here rather than a silent
// round-trip to undefined (the silent-erasure class this slice closes).
type SessionSourceRefKeys<T> = T extends { ref: infer R } ? (R extends unknown ? keyof R : never) : never;
type SessionSourceOptionalRefKey = Exclude<SessionSourceRefKeys<SessionSourceSpec>, "kind">;
const SESSION_SOURCE_OPTIONAL_REF_FIELDS = ["value", "version"] as const satisfies readonly SessionSourceOptionalRefKey[];
type UnenumeratedRefField = Exclude<SessionSourceOptionalRefKey, (typeof SESSION_SOURCE_OPTIONAL_REF_FIELDS)[number]>;
// If a union arm gains an optional ref field that is not enumerated above,
// this line fails to compile and NAMES the missing field in its type.
const _sessionSourceEnumerationComplete: UnenumeratedRefField extends never ? true : ["unserialized sessionSource ref field:", UnenumeratedRefField] = true;
void _sessionSourceEnumerationComplete;

function serializeSessionSource(ss: SessionSourceSpec): Record<string, unknown> {
  const srcRef = ss.ref as Record<string, unknown>;
  const ref: Record<string, unknown> = { kind: ss.ref.kind };
  for (const field of SESSION_SOURCE_OPTIONAL_REF_FIELDS) {
    if (srcRef[field] !== undefined) ref[field] = srcRef[field];
  }
  return { mode: ss.mode, ref };
}

// OPR.0.5.6.23 (desk ruling, transition 45061 on the slice's whole-goal row):
// the services family rides the same presence-invariant seam. The mapped
// record below must name EVERY RigServicesSpec key — a new field on the type
// fails compilation here naming the missing key, never a silent round-trip
// to absence.
const SERVICES_FIELD_EMITTERS: {
  [K in keyof Required<RigServicesSpec>]: (v: NonNullable<RigServicesSpec[K]>) => [string, unknown];
} = {
  kind: (v) => ["kind", v],
  composeFile: (v) => ["compose_file", v],
  projectName: (v) => ["project_name", v],
  profiles: (v) => ["profiles", v],
  downPolicy: (v) => ["down_policy", v],
  waitFor: (v) => ["wait_for", v.map(serializeWaitTarget)],
  surfaces: (v) => ["surfaces", serializeServicesSurfaces(v)],
  checkpoints: (v) => ["checkpoints", v.map(serializeCheckpointHook)],
};

function serializeServices(services: RigServicesSpec): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(SERVICES_FIELD_EMITTERS) as (keyof RigServicesSpec)[]) {
    const value = services[key];
    if (value === undefined) continue;
    const [yamlKey, yamlValue] = SERVICES_FIELD_EMITTERS[key](value as never);
    out[yamlKey] = yamlValue;
  }
  return out;
}

function serializeWaitTarget(target: RigServicesWaitTarget): Record<string, unknown> {
  const t: Record<string, unknown> = {};
  if (target.service !== undefined) t["service"] = target.service;
  if (target.condition !== undefined) t["condition"] = target.condition;
  if (target.url !== undefined) t["url"] = target.url;
  if (target.tcp !== undefined) t["tcp"] = target.tcp;
  return t;
}

function serializeServicesSurfaces(surfaces: RigServicesSurface): Record<string, unknown> {
  const s: Record<string, unknown> = {};
  if (surfaces.urls !== undefined) s["urls"] = surfaces.urls.map((u) => ({ name: u.name, url: u.url }));
  if (surfaces.commands !== undefined) {
    s["commands"] = surfaces.commands.map((c) => ({ name: c.name, command: c.command }));
  }
  return s;
}

function serializeCheckpointHook(hook: RigServicesCheckpointHook): Record<string, unknown> {
  const h: Record<string, unknown> = { id: hook.id, export: hook.exportCommand };
  if (hook.importCommand !== undefined) h["import"] = hook.importCommand;
  return h;
}

/**
 * Pod-aware RigSpec codec. Canonical contract for the AgentSpec reboot.
 */
export class RigSpecCodec {
  static parse(yamlString: string): unknown {
    return parseYaml(yamlString);
  }

  static serialize(spec: RigSpec): string {
    const doc: Record<string, unknown> = {
      version: spec.version,
      name: spec.name,
    };
    if (spec.summary) doc["summary"] = spec.summary;
    if (spec.cultureFile) doc["culture_file"] = spec.cultureFile;
    // OPR.0.4.8.3 Seam B: rig-level permission_policy ref round-trips through serialization.
    if (spec.permissionPolicy) doc["permission_policy"] = spec.permissionPolicy;
    if (spec.nonInterruptive !== undefined) doc["non_interruptive"] = spec.nonInterruptive;
    if (spec.seatSlice) doc["seat_slice"] = spec.seatSlice;
    if (spec.env) doc["env"] = { ...spec.env };
    if (spec.managedBlocks) doc["managed_blocks"] = { ...spec.managedBlocks };
    if (spec.defaultOnboardingPack !== undefined) doc["default_onboarding_pack"] = spec.defaultOnboardingPack;
    if (spec.docs && spec.docs.length > 0) doc["docs"] = spec.docs.map((d) => ({ path: d.path }));
    if (spec.startup) doc["startup"] = serializeStartupBlock(spec.startup);
    if (spec.services) doc["services"] = serializeServices(spec.services);
    // PL-007: optional rig-level workspace block. Repos round-trip with
    // their normalized absolute path; the codec does not strip back to
    // workspace-relative since it has no signal that the original author
    // wrote a relative path.
    if (spec.workspace) {
      const ws: Record<string, unknown> = {
        workspace_root: spec.workspace.workspaceRoot,
        repos: spec.workspace.repos.map((r) => ({ name: r.name, path: r.path, kind: r.kind })),
      };
      if (spec.workspace.defaultRepo !== undefined) ws["default_repo"] = spec.workspace.defaultRepo;
      if (spec.workspace.knowledgeRoot !== undefined) ws["knowledge_root"] = spec.workspace.knowledgeRoot;
      doc["workspace"] = ws;
    }

    doc["pods"] = spec.pods.map((pod) => {
      const p: Record<string, unknown> = {
        id: pod.id,
        label: pod.label,
      };
      if (pod.summary) p["summary"] = pod.summary;
      if (pod.continuityPolicy) {
        const cp: Record<string, unknown> = { enabled: pod.continuityPolicy.enabled };
        if (pod.continuityPolicy.syncTriggers) cp["sync_triggers"] = pod.continuityPolicy.syncTriggers;
        if (pod.continuityPolicy.artifacts) {
          const a: Record<string, unknown> = {};
          if (pod.continuityPolicy.artifacts.sessionLog !== undefined) a["session_log"] = pod.continuityPolicy.artifacts.sessionLog;
          if (pod.continuityPolicy.artifacts.restoreBrief !== undefined) a["restore_brief"] = pod.continuityPolicy.artifacts.restoreBrief;
          if (pod.continuityPolicy.artifacts.quiz !== undefined) a["quiz"] = pod.continuityPolicy.artifacts.quiz;
          cp["artifacts"] = a;
        }
        if (pod.continuityPolicy.restoreProtocol) {
          const rp: Record<string, unknown> = {};
          if (pod.continuityPolicy.restoreProtocol.peerDriven !== undefined) rp["peer_driven"] = pod.continuityPolicy.restoreProtocol.peerDriven;
          if (pod.continuityPolicy.restoreProtocol.verifyViaQuiz !== undefined) rp["verify_via_quiz"] = pod.continuityPolicy.restoreProtocol.verifyViaQuiz;
          cp["restore_protocol"] = rp;
        }
        p["continuity_policy"] = cp;
      }
      if (pod.startup) p["startup"] = serializeStartupBlock(pod.startup);
      // #2829 slice 1: the pod-level cold-start default round-trips too.
      if (pod.coldStart !== undefined) p["cold_start"] = pod.coldStart;
      if (pod.onDemand !== undefined) p["on_demand"] = pod.onDemand;

      p["members"] = pod.members.map((m) => {
        const member: Record<string, unknown> = {
          id: m.id,
          agent_ref: m.agentRef,
          profile: m.profile,
          runtime: m.runtime,
          cwd: m.cwd,
        };
        if (m.label) member["label"] = m.label;
        if (m.codexConfigProfile) member["codex_config_profile"] = m.codexConfigProfile;
        if (m.model) member["model"] = m.model;
        if (m.effort) member["effort"] = m.effort;
        if (m.advisor) member["advisor"] = m.advisor;
        // OPR.0.4.6.FAC1: role round-trips through spec serialization.
        if (m.role) member["role"] = m.role;
        // OPR.0.4.8.3 Seam B: per-seat permission_policy ref round-trips through spec serialization.
        if (m.permissionPolicy) member["permission_policy"] = m.permissionPolicy;
        if (m.claudePermissions !== undefined) member["claude_permissions"] = m.claudePermissions;
        if (m.claudeAutoMode !== undefined) member["claude_auto_mode"] = m.claudeAutoMode;
        if (m.claudeDenyInsteadOfPrompting !== undefined) member["claude_deny_instead_of_prompting"] = m.claudeDenyInsteadOfPrompting;
        if (m.claudeDeniedMcpServers !== undefined) member["claude_denied_mcp_servers"] = m.claudeDeniedMcpServers;
        if (m.claudeTokenRef) member["claude_token"] = { label: m.claudeTokenRef.label, file: m.claudeTokenRef.tokenFile };
        if (m.claudeMcp !== undefined) member["claude_mcp"] = m.claudeMcp;
        if (m.codexPermissions !== undefined) member["codex_permissions"] = m.codexPermissions;
        if (m.launchWrapper !== undefined) member["launch_wrapper"] = [...m.launchWrapper];
        if (m.processLimits !== undefined) member["process_limits"] = processLimitsToSpec(m.processLimits);
        if (m.statuslineThrottle !== undefined) member["statusline_throttle"] = m.statuslineThrottle;
        if (m.claudeRemoteControl !== undefined) member["claude_remote_control"] = m.claudeRemoteControl;
        // #3395: a usable block, or `{}` (the clear); a block that can't be used is never written back.
        if (m.pool !== undefined) member["pool"] = m.pool === null ? {} : serializePoolBlock(m.pool);
        if (m.agentFile) member["agent_file"] = m.agentFile;
        if (m.appendSystemPromptFile) member["append_system_prompt_file"] = m.appendSystemPromptFile;
        if (m.pluginDirs?.length) member["plugin_dirs"] = m.pluginDirs;
        if (m.pluginChannels?.length) member["plugin_channels"] = m.pluginChannels;
        if (m.env) member["env"] = { ...m.env };
        if (m.restorePolicy) member["restore_policy"] = m.restorePolicy;
        if (m.keepAlive !== undefined) member["keep_alive"] = m.keepAlive;
        if (m.startup) member["startup"] = serializeStartupBlock(m.startup);
        // OPR.0.5.6.20 field, OPR.0.5.6.23 fix: parse carries it (schema
        // normalize), so serialize must too — same silent-erasure class.
        if (m.compactionStrategy) member["compaction_strategy"] = m.compactionStrategy;
        // Normalize carries the per-member continuity mechanic too; emit it beside its strategy.
        if (m.mechanic) member["mechanic"] = m.mechanic;
        if (m.sessionSource) {
          member["session_source"] = serializeSessionSource(m.sessionSource);
        }
        // (rebuild ref.value is an array; the codec re-emits it as-is via the
        //  same `ref.value` slot — the YAML serializer handles array emission.)
        if (m.starterRef) {
          member["starter_ref"] = { name: m.starterRef.name };
        }
        // #2829 slice 1: the cold-start opt-in round-trips with the rest of the member.
        if (m.coldStart !== undefined) member["cold_start"] = m.coldStart;
        if (m.onDemand !== undefined) member["on_demand"] = m.onDemand;
        return member;
      });

      p["edges"] = pod.edges.map((e) => ({ kind: e.kind, from: e.from, to: e.to }));
      return p;
    });

    doc["edges"] = spec.edges.map((e) => ({ kind: e.kind, from: e.from, to: e.to }));
    // #4398: the declaration only, so an exported or bundled spec carries no live job state.
    if (spec.watchdogs && spec.watchdogs.length > 0) doc["watchdogs"] = serializeRigSpecWatchdogs(spec.watchdogs);

    return stringifyYaml(doc);
  }
}

function serializeStartupBlock(startup: import("./types.js").StartupBlock): Record<string, unknown> {
  return {
    files: startup.files.map((f) => {
      const file: Record<string, unknown> = { path: f.path };
      if (f.orientation) file["orientation"] = f.orientation;
      if (f.deliveryHint !== "auto") file["delivery_hint"] = f.deliveryHint;
      if (!f.required) file["required"] = false;
      if (f.appliesOn.length !== 2 || !f.appliesOn.includes("fresh_start") || !f.appliesOn.includes("restore")) {
        file["applies_on"] = f.appliesOn;
      }
      return file;
    }),
    actions: startup.actions.map((a) => {
      const action: Record<string, unknown> = {
        type: a.type,
        value: a.value,
        phase: a.phase,
        idempotent: a.idempotent,
      };
      if (a.appliesOn.length !== 2 || !a.appliesOn.includes("fresh_start") || !a.appliesOn.includes("restore")) {
        action["applies_on"] = a.appliesOn;
      }
      return action;
    }),
  };
}

/**
 * Legacy flat-node RigSpec codec (pre-reboot).
 * TODO: Remove when AS-T08b/AS-T12 migrate all consumers.
 */
export class LegacyRigSpecCodec {
  static parse(yamlString: string): unknown {
    return parseYaml(yamlString);
  }

  static serialize(spec: LegacyRigSpec): string {
    const doc = {
      schema_version: spec.schemaVersion,
      name: spec.name,
      version: spec.version,
      nodes: spec.nodes.map((node) => {
        const n: Record<string, unknown> = { id: node.id, runtime: node.runtime };
        if (node.role != null) n["role"] = node.role;
        if (node.model != null) n["model"] = node.model;
        if (node.effort != null) n["effort"] = node.effort;
        if (node.advisor != null) n["advisor"] = node.advisor;
        if (node.claudePermissions !== undefined) n["claude_permissions"] = node.claudePermissions;
        if (node.claudeAutoMode !== undefined) n["claude_auto_mode"] = node.claudeAutoMode;
        if (node.claudeDenyInsteadOfPrompting !== undefined) n["claude_deny_instead_of_prompting"] = node.claudeDenyInsteadOfPrompting;
        if (node.claudeDeniedMcpServers !== undefined) n["claude_denied_mcp_servers"] = node.claudeDeniedMcpServers;
        if (node.claudeTokenRef) n["claude_token"] = { label: node.claudeTokenRef.label, file: node.claudeTokenRef.tokenFile };
        if (node.claudeMcp !== undefined) n["claude_mcp"] = node.claudeMcp;
        if (node.codexPermissions !== undefined) n["codex_permissions"] = node.codexPermissions;
        if (node.launchWrapper !== undefined) n["launch_wrapper"] = [...node.launchWrapper];
        if (node.processLimits !== undefined) n["process_limits"] = processLimitsToSpec(node.processLimits);
        if (node.statuslineThrottle !== undefined) n["statusline_throttle"] = node.statuslineThrottle;
        if (node.claudeRemoteControl !== undefined) n["claude_remote_control"] = node.claudeRemoteControl;
        if (node.cwd != null) n["cwd"] = node.cwd;
        if (node.surfaceHint != null) n["surface_hint"] = node.surfaceHint;
        if (node.workspace != null) n["workspace"] = node.workspace;
        if (node.restorePolicy != null) n["restore_policy"] = node.restorePolicy;
        if (node.packageRefs && node.packageRefs.length > 0) n["package_refs"] = node.packageRefs;
        return n;
      }),
      edges: spec.edges.map((edge) => ({ from: edge.from, to: edge.to, kind: edge.kind })),
    };

    return stringifyYaml(doc);
  }
}
