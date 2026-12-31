import { posix as path } from "node:path";
import { parse as parseYaml } from "yaml";
import { packageDigest, type PackageDigest } from "./bundle-identity.js";
import { parseAgentSpec, normalizeAgentSpec } from "./agent-manifest.js";
import { parsePolicySpec, validatePolicySpec } from "./permission-policy/policy-spec.js";
import { resolveConcreteHint } from "./runtime-adapter.js";
import type { AgentSpec, StartupBlock } from "./types.js";
import { seatAdditionPluginFolder } from "./rigspec-schema.js";
import { allocateSubagentFiles, unusedResourceName, type SubagentFileClaim } from "./profile-resolver.js";
import { normalizePreconditionsBlock } from "./bundle-types.js";

type ObjectValue = Record<string, unknown>;
type SourceRef = { path: string; field?: string };
type Resolution = "archive" | "host_at_launch" | "unresolved";
type Assembler = { openrigVersion: string; commit?: string };
export interface BehaviourIdentity {
  source: ObjectValue | null;
  configurationId: string | null;
  packageDigest: PackageDigest | null;
  assembler: Assembler | null;
  generator: Assembler;
  compatibility?: ObjectValue;
  statedProvenance?: ObjectValue;
  integrity: { digestValid: boolean; filesVerified: boolean };
}
interface FileFact {
  seat?: string;
  kind: string;
  pathOrRef: string;
  resolution: Resolution;
  sourceRefs: SourceRef[];
  delivery?: string;
  trigger?: string;
}
interface WriteFact {
  seat?: string;
  kind: string;
  destinationBase: string;
  path: string;
  operation: string;
  phase: string;
  condition?: string;
  sourceRefs: SourceRef[];
}
export interface BundleServiceBehaviour {
  name: string;
  composeFile: string;
  image: string;
  ports: string[];
  privileged: boolean | string;
  capAdd: string[];
  securityOpt: string[];
  devices: string[];
  environment: string[];
  mounts: string[];
  healthcheck: unknown;
  waitFor: unknown[];
  downPolicy: string;
  unresolved: string[];
  notes: string[];
}
interface GeneratedBehaviour {
  schema: "openrig.bundle-behaviour/v1";
  state: "generated";
  identity: BehaviourIdentity;
  team: Array<{ seat: string; pod: string; member: string; agentRef: string; profile: string; runtime: string; model?: string; cwd: string }>;
  posture: Array<{ seat: string; shellAccess: string; selection: string; basis: "explicit" | "product_default" | "unresolved"; permissionPrompts?: "off" | "on" | "default"; firstRunWarnings?: { claudeBypass: "harness_asks_once" }; nonInterruptive?: "available"; nonInterruptiveDefault?: boolean; nativeEffect: "unknown"; sourceRefs: SourceRef[] }>;
  toldFiles: FileFact[];
  alsoRuns: FileFact[];
  writes: WriteFact[];
  outsideAddresses: Array<{ domain: string; sourceRefs: SourceRef[] }>;
  needs: Array<{ seat?: string; kind: string; name: string; commands?: string[]; versionConstraint?: string; status: "not_checked"; sourceRefs: SourceRef[] }>;
  unknownBeforeLaunch: Array<{ seat?: string; subject: string; reason: string; sourceRefs: SourceRef[] }>;
  /** Present only when bundle.services_enabled is selected. Declarations, not effective deployment. */
  services?: BundleServiceBehaviour[];
}
export type BundleBehaviour = GeneratedBehaviour | {
  schema: "openrig.bundle-behaviour/v1";
  state: "not_generated";
  identity: BehaviourIdentity;
  reason: string;
  localInspectCommand: string;
};
export interface DescribeBundleInput {
  /** Only regular members of the inspected archive. No host filesystem reader. */
  files: ReadonlyMap<string, string>;
  manifest: ObjectValue;
  generator: Assembler;
  digestValid: boolean;
  filesVerified: boolean;
  /** Binary, oversized or unreadable members omitted by the inspection wrapper. */
  omittedFiles?: string[];
  source?: ObjectValue | null;
  configurationId?: string | null;
  assembler?: Assembler | null;
  servicesEnabled?: boolean;
}

const object = (v: unknown): ObjectValue => v !== null && typeof v === "object" && !Array.isArray(v) ? v as ObjectValue : {};
const text = (v: unknown): string | undefined => typeof v === "string" && v.length > 0 ? v : undefined;
const list = (v: unknown): unknown[] => Array.isArray(v) ? v : [];

/** Resolve an archive reference, never an OS path. Internal ../ imports are allowed only while contained. */
function memberPath(base: string, ref: string): string | undefined {
  if (ref.startsWith("/") || ref.startsWith("~") || ref.includes("\\") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(ref)) return undefined;
  const resolved = path.normalize(path.join(base, ref));
  return resolved === ".." || resolved.startsWith("../") ? undefined : resolved;
}

/** Read archive declarations only. This function has no process, filesystem, network or database dependency. */
export function describeBundleBehaviour(input: DescribeBundleInput): BundleBehaviour {
  const { manifest, files } = input;
  const integrityFiles = object(object(manifest.integrity).files);
  const digests = Object.entries(integrityFiles).filter((entry): entry is [string, string] => typeof entry[1] === "string");
  const identity: BehaviourIdentity = {
    source: input.source ?? null,
    configurationId: input.configurationId ?? null,
    packageDigest: manifest.integrity ? packageDigest(Object.fromEntries(digests)) : null,
    assembler: input.assembler ?? null,
    generator: input.generator,
    compatibility: {
      ...(text(object(manifest.compatibility).min_daemon_version) ? { minDaemonVersion: object(manifest.compatibility).min_daemon_version } : {}),
      ...(text(object(manifest.compatibility).min_cli_version) ? { minCliVersion: object(manifest.compatibility).min_cli_version } : {}),
    },
    statedProvenance: object(manifest.provenance),
    integrity: { digestValid: input.digestValid, filesVerified: input.filesVerified },
  };
  const unavailable = (reason: string): BundleBehaviour => ({
    schema: "openrig.bundle-behaviour/v1", state: "not_generated", identity, reason,
    localInspectCommand: "rig bundle inspect <archive> --json",
  });
  if (manifest.schema_version !== 2) return unavailable("A schema-1 archive has no pods or agent refs to describe.");
  try {
    const rigPath = memberPath("", text(manifest.rig_spec) ?? "rig.yaml");
    if (!rigPath || !files.has(rigPath)) return unavailable("The rig spec is not readable inside this archive.");
    const rig = object(parseYaml(files.get(rigPath)!));
    if (!Array.isArray(rig.pods)) return unavailable("This archive has no pod-aware rig spec to describe.");
    const rigRoot = path.dirname(rigPath);
    const view: GeneratedBehaviour = {
      schema: "openrig.bundle-behaviour/v1", state: "generated", identity,
      team: [], posture: [], toldFiles: [], alsoRuns: [], writes: [], outsideAddresses: [], needs: [], unknownBeforeLaunch: [],
    };
    const unknown = (subject: string, reason: string, sourceRefs: SourceRef[] = [], seat?: string) => {
      view.unknownBeforeLaunch.push({ ...(seat ? { seat } : {}), subject, reason, sourceRefs });
    };
    const fileFact = (seat: string | undefined, kind: string, ref: string, base: string, sourceRefs: SourceRef[]): FileFact => {
      const resolved = memberPath(base, ref);
      const present = resolved !== undefined && (files.has(resolved) || [...files.keys()].some(p => p.startsWith(resolved + "/")));
      const resolution: Resolution = present ? "archive" : resolved === undefined ? "host_at_launch" : "unresolved";
      if (!present) unknown(ref, resolution === "host_at_launch" ? "Resolved on the installing host at launch; contents were not read." : "Not present in the inspected archive.", sourceRefs, seat);
      return { ...(seat ? { seat } : {}), kind, pathOrRef: resolved ?? ref, resolution, sourceRefs };
    };
    const write = (seat: string | undefined, kind: string, destinationBase: string, target: string, sourceRefs: SourceRef[], operation = "project", phase = "before_launch") => {
      view.writes.push({ ...(seat ? { seat } : {}), kind, destinationBase, path: target, operation, phase,
        condition: "Subject to configured destinations, runtime support and existing-file conflicts at installation or launch.", sourceRefs });
    };
    const hooks = (fact: FileFact) => {
      if (fact.resolution !== "archive") return;
      const candidates = [...files].filter(([p]) => p === fact.pathOrRef || (p.startsWith(fact.pathOrRef + "/") && /hooks.*\.(json|ya?ml)$/.test(p)));
      const visit = (value: unknown, p: string, field: string) => {
        if (Array.isArray(value)) { value.forEach((v, i) => visit(v, p, `${field}[${i}]`)); return; }
        for (const [key, val] of Object.entries(object(value))) {
          const location = field ? `${field}.${key}` : key;
          if ((key === "command" || key === "script") && typeof val === "string") {
            view.alsoRuns.push({ seat: fact.seat, kind: "hook_command", pathOrRef: val, resolution: "archive",
              trigger: field || "declared hook; native loading determines execution", sourceRefs: [{ path: p, field: location }] });
          } else visit(val, p, location);
        }
      };
      for (const [p, content] of candidates) {
        try { visit(parseYaml(content), p, ""); } catch { unknown(p, "Hook declarations could not be parsed; no code was executed.", [{ path: p }], fact.seat); }
      }
    };
    const loadAgent = (ref: string, base: string): { spec: AgentSpec; dir: string; file: string } | undefined => {
      if (!ref.startsWith("local:")) return undefined;
      const dir = memberPath(base, ref.slice(6));
      if (!dir) return undefined;
      const file = path.join(dir, "agent.yaml");
      const content = files.get(file);
      if (content === undefined) return undefined;
      return { spec: normalizeAgentSpec(parseAgentSpec(content)), dir, file };
    };
    for (const podValue of rig.pods) {
      const pod = object(podValue);
      for (const memberValue of list(pod.members)) {
        const member = object(memberValue);
        if (!text(pod.id) || !text(member.id) || !text(member.agent_ref)) return unavailable("A member is missing its pod, id or agent reference.");
        const seat = `${pod.id}.${member.id}`;
        const sourceRefs = [{ path: rigPath, field: `pods.${pod.id}.members.${member.id}` }];
        const agentRef = String(member.agent_ref);
        const agent = loadAgent(agentRef, rigRoot);
        // #4314: a wrapper spec keeps its stock spec's declaration whole, so defaults, startup and the profile come from the stock spec.
        const stock = agent?.spec.wraps ? loadAgent(agent.spec.wraps.ref, agent.dir) : agent;
        if (!stock && agentRef !== "builtin:terminal" && !text(member.runtime)) {
          return unavailable(`Runtime for ${seat} depends on an AgentSpec that is not readable in this archive.`);
        }
        const profileName = text(member.profile) ?? "default";
        const profile = stock?.spec.profiles[profileName];
        const runtime = text(member.runtime) ?? profile?.preferences?.runtime ?? stock?.spec.defaults?.runtime ?? (agentRef === "builtin:terminal" ? "terminal" : "claude-code");
        const model = text(member.model) ?? profile?.preferences?.model ?? stock?.spec.defaults?.model;
        view.team.push({ seat, pod: String(pod.id), member: String(member.id), agentRef, profile: profileName, runtime, ...(model ? { model } : {}), cwd: text(member.cwd) ?? "." });
        view.needs.push({ seat, kind: "runtime", name: runtime, status: "not_checked", sourceRefs });
        if (runtime !== "terminal") view.needs.push({ seat, kind: "login", name: `${runtime}: the user's own runtime account or provider configuration`, status: "not_checked", sourceRefs });
        let posture: "floor" | "full_bypass" | "auto" | undefined;
        let policySurface: "flag" | "config" | undefined;
        const policy = text(member.permission_policy) ?? text(rig.permission_policy);
        let basis: "explicit" | "product_default" | "unresolved" = policy ? "explicit" : "product_default";
        if (policy === "builtin:yolo") { posture = "full_bypass"; policySurface = "flag"; }
        else if (policy === "builtin:auto") { posture = "auto"; policySurface = "flag"; }
        else if (["builtin:locked", "builtin:standard", "builtin:open"].includes(policy ?? "")) policySurface = "config";
        else if (policy === "none") posture = "floor";
        else if (policy) {
          const p = memberPath(rigRoot, policy);
          const raw = p ? files.get(p) : undefined;
          const parsed = raw === undefined ? undefined : parsePolicySpec(raw);
          if (parsed && !("error" in parsed) && validatePolicySpec(parsed.frontmatter).ok) {
            policySurface = parsed.frontmatter.surface as "flag" | "config";
            if (policySurface === "flag") posture = parsed.frontmatter.launch_posture as "floor" | "full_bypass" | "auto";
          } else { basis = "unresolved"; unknown(policy, "Permission policy could not be resolved from the archive.", sourceRefs, seat); }
        }
        const access = runtime === "terminal" ? "Terminal shell; no native agent permission flag"
          : basis === "unresolved" ? `unresolved policy: ${policy}`
          : runtime === "pi" ? `${posture === "full_bypass" ? "Permission prompts: off; Pi gets full resource trust (full_bypass / approve)" : "resource trust resolved at launch"}; not a native permission policy`
          : posture === "full_bypass" ? runtime === "claude-code" ? "Permission prompts: off; Claude bypasses permissions (full_bypass)"
            : runtime === "codex" ? "Permission prompts: off; Codex runs with full access and never asks (full_bypass)"
            : "full_bypass: native permission bypass / unrestricted sandbox requested"
          : posture === "auto" ? runtime === "claude-code" ? "auto mode (--permission-mode auto)"
            : runtime === "codex" ? (text(member.codex_config_profile) ? `native profile ${member.codex_config_profile}; sandbox and approvals resolved at launch` : "workspace-write (conditional launch floor); approval policy resolved at launch")
            : "runtime-specific access; resolved at launch"
          : policySurface === "config" ? "Action-specific permission configuration; prompt behavior resolved at launch"
          : runtime === "claude-code" ? "acceptEdits (conditional launch floor)"
          : runtime === "codex" ? (text(member.codex_config_profile) ? `native profile ${member.codex_config_profile}; sandbox and approvals resolved at launch` : "workspace-write (conditional launch floor); approval policy resolved at launch")
          : "runtime-specific access; resolved at launch";
        const selection = policy && basis !== "unresolved" ? `${access}; declared policy: ${policy}` : access;
        const hostCodexProfile = runtime === "codex" && text(member.codex_config_profile);
        const nativePermissionSurface = runtime === "claude-code" || runtime === "codex";
        const permissionPrompts = posture === "full_bypass" ? "off"
          : !nativePermissionSurface || hostCodexProfile || policySurface === "config" ? undefined
          : posture === "auto" ? (runtime === "codex" ? "on" : undefined)
          : policySurface === "flag" && posture === "floor" ? "on"
          : basis === "product_default" ? "default" : undefined;
        view.posture.push({ seat, shellAccess: "Can run shell commands as the launching user, subject to runtime and host policy.", selection, basis, ...(permissionPrompts ? { permissionPrompts } : {}), ...(posture === "full_bypass" && nativePermissionSurface ? { nonInterruptive: "available" as const, ...(typeof rig.non_interruptive === "boolean" ? { nonInterruptiveDefault: rig.non_interruptive } : {}) } : {}),
          ...(posture === "full_bypass" && runtime === "claude-code" && rig.non_interruptive !== true ? { firstRunWarnings: { claudeBypass: "harness_asks_once" as const } } : {}),
          nativeEffect: "unknown", sourceRefs });
        const managed = runtime === "claude-code" ? text(object(rig.managed_blocks)["claude-code"]) ?? "CLAUDE.md" : runtime === "codex" ? "AGENTS.md" : undefined;
        if (managed) write(seat, "managed_guidance", "seat_cwd", managed, sourceRefs, "merge managed blocks");
        // OPR.0.7.0.9: a Claude member's own agent, prompt file and plugin folders, copied into its seat storage (never the
        // project) and passed to its launches. A source the archive doesn't hold is unknown here, not present or absent.
        if (runtime === "claude-code") {
          const additions: Array<[kind: string, field: string, ref: unknown, dest: (ref: string) => string]> = [
            // Named as Claude registers it: the agent's frontmatter name when the archive holds the file, else its file name.
            ["launch_agent", "agent_file", member.agent_file, (ref) => {
              const front = files.get(memberPath(rigRoot, ref) ?? "")?.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1];
              const name = front?.match(/^name:[ \t]*(.*)$/m)?.[1]?.trim().replace(/^(["'])(.*)\1$/, "$2");
              return `plugin/agents/${name || path.basename(ref, ".md")}.md`;
            }],
            ["launch_system_prompt", "append_system_prompt_file", member.append_system_prompt_file, () => "additions/system-prompt.md"],
            ...list(member.plugin_dirs).map((dir) => ["launch_plugin_dir", "plugin_dirs", dir, (ref: string) => `additions/plugins/${seatAdditionPluginFolder(ref)}`] as [string, string, unknown, (ref: string) => string]),
          ];
          for (const [kind, field, ref, dest] of additions) {
            if (!text(ref)) continue;
            const fact = fileFact(seat, kind, String(ref), rigRoot, [{ path: rigPath, field: `pods.${pod.id}.members.${member.id}.${field}` }]);
            view.toldFiles.push(fact);
            // A member plugin folder loads like any plugin (through CLAUDE_CODE_PLUGIN_DIRS), so its hooks run too.
            if (kind === "launch_plugin_dir") { view.alsoRuns.push({ ...fact, trigger: "if selected runtime supports and loads this resource" }); hooks(fact); }
            write(seat, kind, "openrig_seat_storage", dest(String(ref)), fact.sourceRefs, "copy");
          }
          // #2044: a member's plugin channels are names, not files: what its launches need from the installing host.
          for (const [index, entry] of list(member.plugin_channels).entries()) {
            if (!text(entry)) continue;
            view.needs.push({ seat, kind: "claude_plugin_channel", name: `Claude plugin channel ${entry} (--channels): its plugin installed, and the channel admitted by Claude's channel policy`,
              status: "not_checked", sourceRefs: [{ path: rigPath, field: `pods.${pod.id}.members.${member.id}.plugin_channels[${index}]` }] });
          }
        }
        const startup = (block: StartupBlock | undefined, base: string, refs: SourceRef[]) => {
          for (const f of block?.files ?? []) {
            const fact = fileFact(seat, "startup", f.path, base, refs);
            const content = fact.resolution === "archive" ? files.get(fact.pathOrRef) : undefined;
            fact.delivery = f.deliveryHint === "auto" && content !== undefined ? resolveConcreteHint(f.path, content, f.orientation) : f.deliveryHint;
            view.toldFiles.push(fact);
            if (fact.delivery === "skill_install" && (runtime === "claude-code" || runtime === "codex")) {
              const root = runtime === "claude-code" ? ".claude" : ".agents";
              write(seat, "startup_skill", "seat_cwd", `${root}/skills/${path.basename(path.dirname(f.path))}/${path.basename(f.path)}`, refs);
            }
          }
          for (const [index, action] of (block?.actions ?? []).entries()) view.alsoRuns.push({ seat, kind: `startup_${action.type}`,
            pathOrRef: action.type === "send_text" ? `${refs[0]?.path}#${refs[0]?.field}.actions[${index}]` : action.value,
            resolution: "archive", trigger: `${action.phase}; ${action.appliesOn.join(", ")}`, sourceRefs: refs });
        };
        if (agent && !stock) unknown(agent.spec.wraps?.ref ?? agentRef, "The wrapped AgentSpec is not readable in this archive; its startup and selected resources are unknown.", [{ path: agent.file, field: "wraps" }], seat);
        if (agent && stock) {
          startup(stock.spec.startup, stock.dir, [{ path: stock.file, field: "startup" }]);
          startup(profile?.startup, stock.dir, [{ path: stock.file, field: `profiles.${profileName}.startup` }]);
          if (!profile) unknown(seat, `Profile ${profileName} is not in the packaged AgentSpec.`, [{ path: stock.file }], seat);
          // Each scope selects in its own spec: the stock spec's selections in the stock spec and its imports, a wrapper's
          // additions in the wrapper, its imports, the stock spec and the stock spec's imports.
          type Loaded = NonNullable<typeof agent>;
          const importsOf = (root: Loaded, into: Loaded[] = [], visited = new Set([root.file])): Loaded[] => {
            for (const imp of root.spec.imports) {
              const child = loadAgent(imp.ref, root.dir);
              if (!child) { unknown(imp.ref, "Imported AgentSpec is not readable in this archive.", [{ path: root.file, field: "imports" }], seat); continue; }
              if (visited.has(child.file)) continue;
              visited.add(child.file); into.push(child); importsOf(child, into, visited);
            }
            return into;
          };
          const scopes: Array<{ root: Loaded; imports: Loaded[]; uses: NonNullable<typeof profile>["uses"] | undefined; field: string }> = [
            { root: stock, imports: importsOf(stock), uses: profile?.uses, field: "uses" },
          ];
          if (stock !== agent) {
            const stockImports = scopes[0]!.imports;
            const own = importsOf(agent).filter(imp => imp.file !== stock.file && !stockImports.some(known => known.file === imp.file));
            scopes.push({ root: agent, imports: [stock, ...stockImports, ...own], uses: agent.spec.profiles[profileName]?.adds, field: "adds.uses" });
          }
          const categories = ["skills", "guidance", "subagents", "plugins", "runtimeResources"] as const;
          const candidatesFor = (scopeRoot: Loaded, imports: Loaded[], category: typeof categories[number], selected: string) => {
            const local = scopeRoot.spec.resources[category].filter(r => r.id === selected).map(resource => ({ owner: scopeRoot, resource }));
            const imported = imports.flatMap(owner => owner.spec.resources[category].filter(r => `${owner.spec.name}:${r.id}` === selected || (!selected.includes(":") && r.id === selected)).map(resource => ({ owner, resource })));
            return local.length ? local : imported;
          };
          // A wrapper's own resource and a stock one that share an id and are both selected stay two resources: the stock one is
          // shown under its spec's qualifier, as the resolver names it, and the wrapper's keeps the id its author wrote.
          const effectiveNames = new Map<string, string>();
          const projectedFiles = new Map<string, string>();   // an added subagent whose file name another selected subagent holds: the file it is written to instead
          if (scopes.length > 1) {
            const wrapperName = scopes[1]!.root.spec.name;
            // Match resolver order: deduplicate origins first, then allocate within each category only.
            for (const category of categories) {
              const selectedHere: Array<{ once: string; name: string; qualified: string }> = [];
              const discoveredIds = new Set<string>();
              for (const selected of scopes[0]!.uses?.[category] ?? []) {
                const found = candidatesFor(scopes[0]!.root, scopes[0]!.imports, category, selected);
                if (found.length !== 1) {
                  if (category === "skills" && !found.length) discoveredIds.add(selected);
                  continue;
                }
                const { owner, resource } = found[0]!;
                const once = `${owner.file}#${category}#${resource.id}`;
                if (!selectedHere.some(entry => entry.once === once)) selectedHere.push({ once, name: selected, qualified: `${owner.spec.name}:${resource.id}` });
              }
              for (const selected of scopes[1]!.uses?.[category] ?? []) {
                const found = candidatesFor(scopes[1]!.root, scopes[1]!.imports, category, selected);
                if (found.length !== 1) continue;
                const { owner, resource } = found[0]!;
                const once = `${owner.file}#${category}#${resource.id}`;
                if (selectedHere.some(entry => entry.once === once)) continue;
                const taken = (name: string) => discoveredIds.has(name) || selectedHere.some(entry => entry.name === name);
                const clash = selectedHere.find(entry => entry.name === selected);
                const discovered = category === "skills" && (scopes[0]!.uses?.skills ?? []).includes(selected)
                  && !candidatesFor(scopes[0]!.root, scopes[0]!.imports, category, selected).length;
                let name = selected;
                if (clash && clash.qualified !== clash.name && !taken(clash.qualified)) clash.name = clash.qualified;
                else if (clash || discovered) name = unusedResourceName(`${wrapperName}:${resource.id}`, taken);
                selectedHere.push({ once, name, qualified: `${owner.spec.name}:${resource.id}` });
              }
              for (const entry of selectedHere) effectiveNames.set(entry.once, entry.name);
            }
            // The resolver's own allocation (`allocateSubagentFiles`), given the same claims in the same order: the stock selections,
            // then each addition in turn.
            const claims: SubagentFileClaim[] = [];
            for (const selected of scopes[0]!.uses?.subagents ?? []) {
              const found = candidatesFor(scopes[0]!.root, scopes[0]!.imports, "subagents", selected);
              if (found.length === 1) claims.push({ key: `${found[0]!.owner.file}#subagents#${found[0]!.resource.id}`, file: path.basename((found[0]!.resource as { path: string }).path) });
            }
            for (const selected of scopes[1]!.uses?.subagents ?? []) {
              const found = candidatesFor(scopes[1]!.root, scopes[1]!.imports, "subagents", selected);
              if (found.length !== 1) continue;
              const key = `${found[0]!.owner.file}#subagents#${found[0]!.resource.id}`;
              if (claims.some(claim => claim.key === key)) continue;
              claims.push({ key, file: path.basename((found[0]!.resource as { path: string }).path), candidates: [effectiveNames.get(key) ?? selected, `${wrapperName}:${found[0]!.resource.id}`] });
            }
            for (const [once, got] of allocateSubagentFiles(claims)) {
              projectedFiles.set(once, got.file);
            }
          }
          const seen = new Set<string>();
          for (const { root: scopeRoot, imports, uses, field } of scopes) for (const category of categories) {
            for (const selected of uses?.[category] ?? []) {
              const candidates = candidatesFor(scopeRoot, imports, category, selected);
              const selectedRefs = [{ path: scopeRoot.file, field: `profiles.${profileName}.${field}.${category}` }];
              if (candidates.length !== 1) {
                const discoveredSkill = !candidates.length && category === "skills";
                const fact: FileFact = { seat, kind: category, pathOrRef: selected, resolution: discoveredSkill ? "host_at_launch" : "unresolved", sourceRefs: selectedRefs };
                (category === "plugins" || category === "runtimeResources" ? view.alsoRuns : view.toldFiles).push(fact);
                unknown(selected, candidates.length ? "Ambiguous packaged resource selection." : discoveredSkill
                  ? "Selected skill may come from the host catalog; not resolved before launch."
                  : "Selected resource is not declared in the packaged AgentSpecs.", selectedRefs, seat);
                continue;
              }
              const { owner, resource } = candidates[0]!;
              // The same resource selected twice, by the stock spec and by its wrapper, is one resource.
              const once = `${owner.file}#${category}#${resource.id}`;
              if (seen.has(once)) continue;
              seen.add(once);
              const named = effectiveNames.get(once) ?? selected;   // what the seat's folder and the merged files call it
              const portableMcp = category === "runtimeResources" && "type" in resource && resource.type === "mcp_servers"
                && (runtime === "claude-code" || runtime === "codex");
              if ("runtime" in resource && resource.runtime !== runtime && !(portableMcp && resource.runtime === "*")) continue;
              if (category === "plugins" && "pluginType" in resource &&
                ((resource.pluginType === "codex" && runtime === "claude-code") || (resource.pluginType === "claude" && runtime === "codex"))) continue;
              const ref = "source" in resource ? resource.source.path : resource.path;
              const fact = fileFact(seat, category, ref, owner.dir, [{ path: owner.file, field: `resources.${category}.${resource.id}` }]);
              if (category === "plugins" || category === "runtimeResources") {
                view.alsoRuns.push({ ...fact, trigger: "if selected runtime supports and loads this resource" });
                hooks(fact);
              }
              else view.toldFiles.push(fact);
              if (category === "guidance") continue; // the managed destination is listed once per seat
              if (portableMcp) continue; // Delivered as native launch options; no resource file is projected.
              const root = runtime === "claude-code" ? ".claude" : runtime === "codex" ? ".agents" : undefined;
              if (root && category === "skills") write(seat, category, "seat_cwd", `${root}/skills/${named}`, fact.sourceRefs);
              else if (root && category === "plugins") write(seat, category, "seat_cwd", `${runtime === "codex" ? ".codex" : root}/plugins/${named}`, fact.sourceRefs);
              else if (root && category === "subagents") write(seat, category, "seat_cwd", `${runtime === "claude-code" ? ".claude/agents" : ".agents"}/${projectedFiles.get(once) ?? path.basename(ref)}`, fact.sourceRefs);
              else if (root && category === "runtimeResources" && "type" in resource) {
                // Match the adapters' declared destinations without calling them or reading host settings.
                if (runtime === "codex" && resource.type === "codex_config_fragment") {
                  write(seat, category, "codex_home", "config.toml", fact.sourceRefs, "merge managed configuration fragment");
                } else if (runtime === "codex" && resource.type === "codex_tool_hooks") {
                  write(seat, category, "codex_home", "config.toml", fact.sourceRefs, "add declared PreToolUse and PostToolUse hooks");
                } else if (runtime === "claude-code" && ["claude_settings_fragment", "claude_activity_hooks"].includes(resource.type)) {
                  write(seat, category, "seat_cwd", ".claude/settings.local.json", fact.sourceRefs, "merge settings or managed hooks");
                } else if (runtime === "claude-code" && resource.type === "claude_mcp_fragment") {
                  write(seat, category, "seat_cwd", ".mcp.json", fact.sourceRefs, "merge MCP configuration fragment");
                } else write(seat, category, "seat_cwd", `${root}/extensions/${named}`, fact.sourceRefs);
              }
              else unknown(selected, "Projection destination depends on the installed runtime adapter.", fact.sourceRefs, seat);
            }
          }
        } else if (agentRef !== "builtin:terminal") unknown(agentRef, "AgentSpec is not readable in this archive; its selected resources are unknown.", sourceRefs, seat);
        if (text(rig.culture_file)) {
          const fact = fileFact(seat, "culture", String(rig.culture_file), rigRoot, [{ path: rigPath, field: "culture_file" }]);
          const content = fact.resolution === "archive" ? files.get(fact.pathOrRef) : undefined;
          view.toldFiles.push({ ...fact, delivery: content === undefined ? "auto" : resolveConcreteHint(fact.pathOrRef, content) });
        }
        // These overlays use the RigSpec directory, unlike AgentSpec/profile startup.
        for (const [raw, field] of [[rig.startup, "startup"], [pod.startup, `pods.${pod.id}.startup`], [member.startup, `pods.${pod.id}.members.${member.id}.startup`]] as const) {
          if (raw) startup(normalizeAgentSpec({ name: "overlay", version: "1", startup: raw }).startup, rigRoot, [{ path: rigPath, field }]);
        }
        if (member.session_source || member.starter_ref) unknown(seat, "Prior conversation, starter and rebuild inputs are resolved at launch.", sourceRefs, seat);
      }
    }
    if (rig.services) {
      const services = object(rig.services);
      const refs = [{ path: rigPath, field: "services" }];
      const composeFact = fileFact(undefined, "services", text(services.compose_file) ?? "compose.yaml", rigRoot, refs);
      view.alsoRuns.push({ ...composeFact, trigger: "before agent launch; existing health checks still apply" });
      view.needs.push({ kind: "tool", name: "Docker Compose and the declared services", status: "not_checked", sourceRefs: refs });
      if (input.servicesEnabled) {
        const content = composeFact.resolution === "archive" ? files.get(composeFact.pathOrRef) : undefined;
        if (content !== undefined) {
          try {
            const compose = object(parseYaml(content, { merge: true }));
            if (!compose.services || Array.isArray(compose.services) || typeof compose.services !== "object") throw new Error("Missing service declarations");
            view.services = Object.entries(object(compose.services)).map(([name, value]) => {
              const service = object(value);
              const declared = (v: unknown): string => typeof v === "string" ? v : JSON.stringify(v) ?? String(v);
              const hostDependent = (v: unknown) => /\$(?:[A-Za-z_]|\{)/.test(JSON.stringify(v ?? "").replace(/\$\$/g, ""));
              const strings = (v: unknown) => list(v).map(declared);
              const env = Array.isArray(service.environment)
                ? Object.fromEntries(service.environment.filter((v): v is string => typeof v === "string").map(v => {
                    const equal = v.indexOf("="); return equal < 0 ? [v, null] : [v.slice(0, equal), v.slice(equal + 1)];
                  }))
                : object(service.environment);
              const unresolved = new Set<string>();
              for (const [field, val] of Object.entries({ image: service.image, ports: service.ports, mounts: service.volumes, healthcheck: service.healthcheck, waitFor: services.wait_for, privileges: [service.privileged, service.cap_add, service.security_opt, service.devices], downPolicy: services.down_policy })) {
                if (hostDependent(val)) unresolved.add(field);
              }
              if (Object.values(env).some(v => v == null || hostDependent(v)) || service.env_file) unresolved.add("environment");
              const notes: string[] = [];
              const summarized = new Set(["image", "ports", "privileged", "cap_add", "security_opt", "devices", "environment", "volumes", "healthcheck"]);
              const otherKeys = Object.keys(service).filter(key => !summarized.has(key)).sort();
              if (otherKeys.length) notes.push(`Also declared, not summarized: ${otherKeys.join(", ")}`);
              if (service.build) notes.push("Build context is declared; its contents and build effects were not evaluated.");
              if (service.env_file) notes.push("Environment files are declared; their contents and effective values are not resolved by this summary.");
              if (service.extends || compose.include) notes.push("Additional Compose sources are not resolved; this summary is incomplete.");
              if (text(service.image)?.startsWith("hashicorp/vault:") && env.VAULT_DEV_ROOT_TOKEN_ID === "openrig-dev-token") {
                notes.push("Vault development demonstration with the public dev token openrig-dev-token; not for real secrets.");
                if (env.VAULT_DEV_LISTEN_ADDRESS === "0.0.0.0:8200") notes.push("The dev listener is declared on all interfaces at port 8200; this does not certify the effective host deployment.");
              }
              return {
                name, composeFile: composeFact.pathOrRef, image: text(service.image) ?? "not declared",
                ports: strings(service.ports), privileged: typeof service.privileged === "boolean" ? service.privileged : text(service.privileged) ?? (service.privileged == null ? "not declared" : "unresolved"),
                capAdd: strings(service.cap_add), securityOpt: strings(service.security_opt), devices: strings(service.devices),
                environment: Object.keys(env), mounts: strings(service.volumes), healthcheck: service.healthcheck ?? null,
                waitFor: list(services.wait_for), downPolicy: text(services.down_policy) ?? "down", unresolved: [...unresolved], notes,
              };
            });
          } catch {
            unknown(composeFact.pathOrRef, "The archived Compose declarations could not be described; no service or host configuration was evaluated.", refs);
          }
        }
      }
      for (const hook of list(services.checkpoints)) {
        for (const field of ["export_command", "import_command"]) {
          const command = text(object(hook)[field]);
          if (command) view.alsoRuns.push({ kind: "service_checkpoint", pathOrRef: command, resolution: "archive", trigger: field, sourceRefs: refs });
        }
      }
    }
    const preconditions = normalizePreconditionsBlock(manifest.preconditions);
    if (manifest.preconditions !== undefined && !preconditions) unknown("Bundle preconditions", "The archive's setup declarations could not be described; no setup was checked or executed.", [{ path: "bundle.yaml", field: "preconditions" }]);
    for (const [index, precondition] of (preconditions ?? []).entries()) {
      view.needs.push({ kind: "precondition", ...precondition, status: "not_checked", sourceRefs: [{ path: "bundle.yaml", field: `preconditions[${index}]` }] });
    }
    for (const [key, name] of [["min_daemon_version", "OpenRig daemon"], ["min_cli_version", "OpenRig CLI"]] as const) {
      const versionConstraint = text(object(manifest.compatibility)[key]);
      if (versionConstraint) view.needs.push({ kind: "version", name, versionConstraint: `>=${versionConstraint}`, status: "not_checked", sourceRefs: [{ path: "bundle.yaml", field: `compatibility.${key}` }] });
    }
    write(undefined, "bundle_files", "install_target", ".", [{ path: "bundle.yaml" }], "materialize archive");
    for (const [key, destinationBase] of Object.entries({ skills: "openrig_home/packages", plugins: "openrig_home/plugins", workflow_specs: "workspace.specs/workflows", context_packs: "context.root", agent_images: "openrig_home/agent-images" })) {
      for (const entry of list(manifest[key])) {
        const ref = text(entry) ?? text(object(object(entry).source).path);
        if (ref) {
          const destination = key === "plugins" ? text(object(entry).id) ?? ref
            : key === "context_packs" ? path.basename(path.dirname(ref))
            : key === "skills" ? ref.replace(/^(packages|skills)\//, "") : path.basename(ref);
          write(undefined, key, destinationBase, destination, [{ path: "bundle.yaml", field: key }], "add to configured library");
        }
      }
    }
    if (text(object(manifest.project).id)) {
      const refs = [{ path: "bundle.yaml", field: "project" }];
      write(undefined, "project_files", "workspace.projects_root", String(object(manifest.project).id), refs, "materialize carried project if absent");
      write(undefined, "project_registration", "workspace.catalog_path", ".", refs, "register carried project and associate installed rig");
    }
    const domains = new Map<string, SourceRef[]>();
    for (const [p, content] of [...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
      for (const match of content.matchAll(/https?:\/\/[^\s<>"'`\])}]+/g)) {
        try {
          const domain = new URL(match[0]).hostname;
          const refs = domains.get(domain) ?? [];
          if (!refs.some(r => r.path === p)) refs.push({ path: p });
          domains.set(domain, refs);
        } catch { /* Literal text that is not a URL carries no inferred destination. */ }
      }
    }
    view.outsideAddresses = [...domains].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([domain, sourceRefs]) => ({ domain, sourceRefs }));
    unknown("host and native settings", "Effective permissions, login, model availability, runtime versions, host catalogs/plugins and configured paths are not checked before launch.");
    unknown("runtime behavior", "Scripts and agents can compute other actions and addresses. Literal URL occurrences are not a prediction of network traffic.");
    unknown("built-in and host integration", "The installed OpenRig/runtime adds culture, onboarding, session identity and host context, and can provision runtime hook/settings files. Those bytes and effects are outside this archive.");
    if (input.omittedFiles?.length) unknown("unread text", "Binary, oversized or unreadable members were not scanned; this view cannot account for their contents.", input.omittedFiles.map(p => ({ path: p })));
    return view;
  } catch (error) {
    return unavailable(`Archive declarations could not be described: ${error instanceof Error ? error.message : String(error)}`);
  }
}
