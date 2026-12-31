import nodePath from "node:path";
import { createHash } from "node:crypto";
import { isAlias, isScalar, isSeq, parseDocument } from "yaml";
import { RigSpecCodec } from "./rigspec-codec.js";
import { RigSpecSchema, poolAdvisories } from "./rigspec-schema.js";
import { assertShippableSubstance, resolveAgentRef, type AgentResolverFsOps, type ResolvedAgentSpec } from "./agent-resolver.js";
import { serializePodBundleManifest, type PodBundleManifest, type PodBundleAgentEntry, type PodBundleAgentImportEntry, type BundleProvenance, type BundleCompatibility } from "./bundle-types.js";
import type { RigSpec, StartupBlock } from "./types.js";

export interface PodAssemblerFsOps extends AgentResolverFsOps {
  /** Raw bytes, for files the bundle copies verbatim (agent packages, culture, docs, startup files). */
  readFileBuffer(path: string): Uint8Array;
  realpath(path: string): string;
  mkdirp(path: string): void;
  /** Source permission bits, used to preserve executable bundle assets. */
  fileMode?(path: string): number;
  writeFile(path: string, content: string | Uint8Array, mode?: number): void;
  copyDir(src: string, dest: string): void;
  listFiles(dirPath: string, onReadError?: (path: string, error: unknown) => boolean): string[];
}

export interface PodAssembleOptions {
  rigRoot: string;
  rigSpecPath: string;
  outputDir: string;
  bundleName: string;
  bundleVersion: string;
  /** Opt-in from bundle.services_enabled; omitted preserves the existing archive. */
  servicesEnabled?: boolean;
  /**
   * Optional Item-1 provenance input. Caller fills the fields it knows
   * (sourceHost, authorSession, daemonVersion, cliVersion, sourceRigId,
   * sourceRigName, notes). The assembler mirrors root createdAt into
   * provenance.createdAt unless caller pre-set it (caller value wins
   * for test determinism). Missing block = no provenance recorded
   * (backward compat).
   */
  provenance?: BundleProvenance;
  /**
   * Optional Item-2 compatibility input. Caller declares minimum
   * daemon + CLI versions and optional schema_version reaffirmation.
   * Missing block = no compatibility recorded (backward compat).
   */
  compatibility?: BundleCompatibility;
}

export interface PodAssembleResult {
  manifest: PodBundleManifest;
  collectedFiles: string[];
  warnings?: string[];
}

/**
 * Pod-aware bundle assembler. Walks embedded pod members' agent_ref to
 * collect AgentSpecs and their resources/imports. Produces a self-contained
 * bundle with rewritten refs.
 */
export class PodBundleAssembler {
  private fs: PodAssemblerFsOps;

  constructor(deps: { fsOps: PodAssemblerFsOps }) {
    this.fs = deps.fsOps;
  }

  /**
   * Assemble a pod-aware bundle from a rig spec.
   * @param opts - assembly options
   * @returns manifest and list of collected files
   */
  assemble(opts: PodAssembleOptions): PodAssembleResult {
    // 1. Parse + validate rig spec
    if (!this.fs.exists(opts.rigSpecPath)) {
      throw new Error(`Rig spec not found: ${opts.rigSpecPath}`);
    }
    const rigSpecYaml = this.fs.readFile(opts.rigSpecPath);
    const raw = RigSpecCodec.parse(rigSpecYaml);
    const validation = RigSpecSchema.validate(raw);
    if (!validation.valid) {
      throw new Error(`Invalid rig spec: ${validation.errors.join("; ")}`);
    }
    const rigSpec = RigSpecSchema.normalize(raw as Record<string, unknown>);

    // 2. Collect all files
    const collectedFiles: string[] = [];
    const agentEntries: PodBundleAgentEntry[] = [];
    const resolvedAgentPaths = new Set<string>();
    const vendorPaths = new Map<string, string>();
    // Compared without letter case: on a case-insensitive volume agents/Worker-2 and agents/worker-2 are one folder.
    const usedVendorPaths = new Set<string>();
    // A name can hold a slash: agents/worker-2/sub is inside agents/worker-2, so one copy could replace the other's files.
    const overlapsVendorPath = (candidate: string): boolean => {
      const folder = `${candidate.toLowerCase()}/`;
      return [...usedVendorPaths].some((used) => folder.startsWith(`${used}/`) || `${used}/`.startsWith(folder));
    };
    let rigAgentFolders: Set<string> | undefined;
    const rigHasFolder = (candidate: string): boolean => {
      rigAgentFolders ??= new Set(this.fs.listFiles(nodePath.join(opts.rigRoot, "agents"), () => true)
        .map((file) => `agents/${file.split(/[\\/]/)[0]!}`.toLowerCase()));
      return rigAgentFolders.has(candidate.toLowerCase()) || this.fs.exists(nodePath.join(opts.rigRoot, candidate));
    };
    const vendorPathFor = (agent: ResolvedAgentSpec): string => {
      const existing = vendorPaths.get(agent.sourcePath);
      if (existing) return existing;
      const base = `agents/${agent.spec.name}`;
      let path = base;
      // A suffixed folder must not land on one the rig already has: its declared files travel at their own paths.
      const taken = (candidate: string) => overlapsVendorPath(candidate)
        || (candidate !== base && rigHasFolder(candidate));
      // Flattened, so the suffixed folder can't stay inside another agent's, and cut to fit the 255-byte limit on a folder name.
      const stem = Buffer.from(agent.spec.name.replace(/\//g, "-")).subarray(0, 200).toString().replace(/\uFFFD+$/, "");
      for (let suffix = 2; taken(path); suffix++) path = `agents/${stem}-${suffix}`;
      vendorPaths.set(agent.sourcePath, path);
      usedVendorPaths.add(path.toLowerCase());
      return path;
    };
    // Wrappers can share a base: a second pass over its file would match refs the first pass already rewrote.
    const rewrittenDirs = new Set<string>();
    const unresolvedSkills = new Set<string>();

    // 2a. Rig spec — written after ref rewriting (deferred to step 4)
    this.fs.mkdirp(opts.outputDir);
    collectedFiles.push("rig.yaml");

    // Track ref rewrites: originalRef -> vendored local: ref
    const refRewrites = new Map<string, string>();

    // 2b. Culture file
    if (rigSpec.cultureFile) {
      this.collectRigFile(rigSpec.cultureFile, opts.rigRoot, opts.outputDir, collectedFiles);
    }

    // 2b2. Docs files — required when declared (unlike culture/startup which are optional)
    if (rigSpec.docs) {
      for (const doc of rigSpec.docs) {
        const absPath = nodePath.resolve(opts.rigRoot, doc.path);
        if (!this.fs.exists(absPath)) {
          throw new Error(`Declared doc file not found: ${doc.path} (resolved to ${absPath}). Remove it from the docs field or create the file.`);
        }
        this.collectRigFile(doc.path, opts.rigRoot, opts.outputDir, collectedFiles);
      }
    }

    if (opts.servicesEnabled && rigSpec.services) {
      const composeFile = rigSpec.services.composeFile;
      this.collectRigFile(composeFile, opts.rigRoot, opts.outputDir, collectedFiles);
    }

    // 2c. Rig startup files
    this.collectStartupFiles(rigSpec.startup, opts.rigRoot, opts.outputDir, collectedFiles);

    // 2d. Walk pods
    for (const pod of rigSpec.pods) {
      // Pod startup files
      this.collectStartupFiles(pod.startup, opts.rigRoot, opts.outputDir, collectedFiles);

      for (const member of pod.members) {
        // Member startup files
        this.collectStartupFiles(member.startup, opts.rigRoot, opts.outputDir, collectedFiles);
        // OPR.0.7.0.9 — a Claude member's own agent file, prompt file and plugin folders travel at their spec-relative paths,
        // so an installed bundle's seat gets them. Declared means required: a missing one is refused here, not at install.
        this.collectMemberAdditions(member, `${pod.id}.${member.id}`, opts.rigRoot, opts.outputDir, collectedFiles);

        // Terminal members are bundle-native sentinels, not vendored agents.
        if (member.agentRef === "builtin:terminal") {
          continue;
        }

        // Resolve agent_ref
        const result = resolveAgentRef(member.agentRef, opts.rigRoot, this.fs);
        if (!result.ok) {
          throw new Error(`Failed to resolve agent_ref "${member.agentRef}" for member ${pod.id}.${member.id}: ${result.code === "validation_failed" ? (result as { errors: string[] }).errors.join("; ") : (result as { error: string }).error}`);
        }

        // Limit recoverable read errors to the resolved agents' declared skill trees.
        const declaredSkills = [result.resolved, ...result.imports].flatMap(agent =>
          agent.spec.resources.skills.map(skill => ({
            path: nodePath.resolve(agent.sourcePath, skill.path),
            warning: `Agent "${agent.spec.name}" has unresolved declared skill "${skill.id}" at "${skill.path}" (missing or inaccessible)`,
          })),
        );
        for (const skill of declaredSkills) if (!this.fs.exists(skill.path)) unresolvedSkills.add(skill.warning);
        const onReadError = (path: string, error: unknown): boolean => {
          if (!["ENOENT", "EACCES", "EPERM"].includes((error as { code?: string })?.code ?? "")) return false;
          const affected = declaredSkills.filter(skill => path === skill.path || path.startsWith(skill.path + nodePath.sep));
          for (const skill of affected) unresolvedSkills.add(skill.warning);
          return affected.length > 0;
        };

        // Dedup: skip if already collected (but still record rewrite)
        const agentVendorPath = vendorPathFor(result.resolved);
        refRewrites.set(member.agentRef, `local:${agentVendorPath}`);

        if (resolvedAgentPaths.has(result.resolved.sourcePath)) continue;
        resolvedAgentPaths.add(result.resolved.sourcePath);
        this.vendorDirectory(result.resolved.sourcePath, nodePath.join(opts.outputDir, agentVendorPath), collectedFiles, agentVendorPath, onReadError);

        // Collect import entries — always record provenance, only vendor once
        const importEntries: PodBundleAgentImportEntry[] = [];
        const wrapped = result.resolved.wrapped;
        for (const imp of result.imports) {
          const importVendorPath = vendorPathFor(imp);

          // Vendor files only once (dedup by path), but always record importEntry
          if (!resolvedAgentPaths.has(imp.sourcePath)) {
            resolvedAgentPaths.add(imp.sourcePath);
            this.vendorDirectory(imp.sourcePath, nodePath.join(opts.outputDir, importVendorPath), collectedFiles, importVendorPath, onReadError);
          }

          importEntries.push({
            name: imp.spec.name,
            version: imp.spec.version,
            path: importVendorPath,
            originalRef: wrapped
              ? wrapped.refs.find((r) => r.spec.sourcePath === imp.sourcePath)?.ref ?? `unknown:${imp.spec.name}`
              : this.findOriginalImportRef(result.resolved.spec, imp.spec.name, result.imports),
            hash: imp.hash,
          });
        }

        // #4314: a wrapper's own file points at the stock spec (`wraps`) and at its imports, and the stock spec's file at
        // its imports: each is rewritten to the vendored folders, so an installed bundle resolves them from the archive.
        if (wrapped) {
          for (const [file, dir] of [["wrapper", agentVendorPath], ["base", vendorPathFor(wrapped.base)]] as const) {
            if (rewrittenDirs.has(dir)) continue;
            rewrittenDirs.add(dir);
            this.rewriteAgentYamlImportRefs(
              nodePath.join(opts.outputDir, dir, "agent.yaml"),
              dir,
              wrapped.refs.filter((r) => r.file === file).map((r) => ({ originalRef: r.ref, vendoredPath: vendorPathFor(r.spec) })),
            );
          }
        }

        // Rewrite vendored agent.yaml import refs to local: vendored paths
        if (!wrapped && result.imports.length > 0 && !rewrittenDirs.has(agentVendorPath)) {
          rewrittenDirs.add(agentVendorPath);
          this.rewriteAgentYamlImportRefs(
            nodePath.join(opts.outputDir, agentVendorPath, "agent.yaml"),
            agentVendorPath,
            result.imports.map((imp) => ({
              originalRef: this.findOriginalImportRef(result.resolved.spec, imp.spec.name, result.imports),
              vendoredPath: vendorPathFor(imp),
            })),
          );
        }

        agentEntries.push({
          name: result.resolved.spec.name,
          version: result.resolved.spec.version,
          path: agentVendorPath,
          originalRef: member.agentRef,
          hash: result.resolved.hash,
          importEntries,
        });
      }
    }

    // 3. Write rewritten rig.yaml with vendored agent_ref values
    const rewrittenRigYaml = this.rewriteRigSpecRefs(rigSpecYaml, refRewrites);
    this.fs.writeFile(nodePath.join(opts.outputDir, "rig.yaml"), rewrittenRigYaml);

    // 4. Build manifest
    const createdAt = new Date().toISOString();
    const manifest: PodBundleManifest = {
      schemaVersion: 2,
      name: opts.bundleName,
      version: opts.bundleVersion,
      createdAt,
      rigSpec: "rig.yaml",
      agents: agentEntries,
      cultureFile: rigSpec.cultureFile,
    };
    if (opts.provenance) {
      manifest.provenance = {
        ...opts.provenance,
        createdAt: opts.provenance.createdAt ?? createdAt,
      };
    }
    // #3395: a malformed pool block is not carried (the rig.yaml is written from the normalized spec) and is listed here
    const warnings = [...unresolvedSkills, ...poolAdvisories(raw)];
    if (warnings.length > 0) {
      // Reuse durable provenance notes so inspect and recovery see the same caveat.
      const warning = warnings.join("; ");
      manifest.provenance = {
        ...(manifest.provenance ?? { createdAt }),
        notes: manifest.provenance?.notes ? `${manifest.provenance.notes} | ${warning}` : warning,
      };
    }
    if (opts.compatibility) {
      manifest.compatibility = { ...opts.compatibility };
    }

    // Write manifest
    this.fs.writeFile(
      nodePath.join(opts.outputDir, "bundle.yaml"),
      serializePodBundleManifest(manifest),
    );
    collectedFiles.push("bundle.yaml");

    return { manifest, collectedFiles, ...(warnings.length > 0 ? { warnings } : {}) };
  }

  private collectMemberAdditions(member: { agentFile?: string; appendSystemPromptFile?: string; pluginDirs?: string[] }, seat: string,
    rigRoot: string, outputDir: string, collected: string[]): void {
    const declared = (relPath: string, key: string): string => {
      const absPath = nodePath.resolve(rigRoot, relPath);
      if (!this.fs.exists(absPath)) throw new Error(`Declared ${key} not found for member ${seat}: ${relPath} (resolved to ${absPath}).`);
      return absPath;
    };
    for (const [relPath, key] of [[member.agentFile, "agent_file"], [member.appendSystemPromptFile, "append_system_prompt_file"]] as const) {
      if (!relPath) continue;
      declared(relPath, key);
      this.collectRigFile(relPath, rigRoot, outputDir, collected);
    }
    for (const relPath of member.pluginDirs ?? []) {
      const realRoot = this.fs.realpath(nodePath.resolve(rigRoot));
      const realDir = this.fs.realpath(declared(relPath, "plugin_dirs folder"));
      if (realDir !== realRoot && !realDir.startsWith(nodePath.join(realRoot, nodePath.sep))) {
        throw new Error(`"${relPath}" resolves outside the rig root through a symlink; copy the folder into the rig to bundle it`);
      }
      this.vendorDirectory(realDir, nodePath.join(outputDir, relPath), collected, relPath);
    }
  }

  private collectRigFile(relPath: string, rigRoot: string, outputDir: string, collected: string[]): void {
    const root = nodePath.resolve(rigRoot);
    const absPath = nodePath.resolve(root, relPath);
    if (absPath !== root && !absPath.startsWith(nodePath.join(root, nodePath.sep))) {
      throw new Error(`Path traversal detected: "${relPath}" escapes rig root`);
    }
    if (!this.fs.exists(absPath)) return; // optional files may not exist
    const realRoot = this.fs.realpath(root);
    const realPath = this.fs.realpath(absPath);
    if (realPath !== realRoot && !realPath.startsWith(nodePath.join(realRoot, nodePath.sep))) {
      throw new Error(`"${relPath}" resolves outside the rig root through a symlink; copy the file into the rig to bundle it`);
    }
    const content = this.fs.readFileBuffer(realPath);
    const sourceMode = this.fs.fileMode?.(realPath);
    const mode = sourceMode === undefined ? undefined : sourceMode | 0o600;
    assertShippableSubstance([{ path: relPath, bytes: content }]);
    this.fs.mkdirp(nodePath.dirname(nodePath.join(outputDir, relPath)));
    this.fs.writeFile(nodePath.join(outputDir, relPath), content, mode);
    collected.push(relPath);
  }

  private collectStartupFiles(startup: StartupBlock | undefined, rigRoot: string, outputDir: string, collected: string[]): void {
    if (!startup) return;
    for (const file of startup.files) {
      this.collectRigFile(file.path, rigRoot, outputDir, collected);
    }
  }

  private vendorDirectory(srcDir: string, destDir: string, collected: string[], relPrefix: string, onReadError?: (path: string, error: unknown) => boolean): void {
    const files = this.fs.listFiles(srcDir, onReadError);
    const sources: Array<{ file: string; content: Uint8Array; mode: number | undefined }> = [];
    for (const file of files) {
      const sourcePath = nodePath.join(srcDir, file);
      try {
        sources.push({ file, content: this.fs.readFileBuffer(sourcePath), mode: this.fs.fileMode?.(sourcePath) });
      } catch (error) {
        if (!onReadError?.(sourcePath, error)) throw error;
      }
    }
    assertShippableSubstance(sources.map(({ file, content }) => ({
      path: nodePath.join(relPrefix, file),
      bytes: content,
    })));
    this.fs.mkdirp(destDir);
    for (const { file, content, mode } of sources) {
      const destPath = nodePath.join(destDir, file);
      this.fs.mkdirp(nodePath.dirname(destPath));
      // Staging may rewrite this file later; keep execute/access bits while
      // allowing the staging owner to read and write read-only sources.
      this.fs.writeFile(destPath, content, mode === undefined ? undefined : mode | 0o600);
      collected.push(nodePath.join(relPrefix, file).replace(/\\/g, "/"));
    }
  }

  private findOriginalImportRef(spec: import("./types.js").AgentSpec, importName: string, resolvedImports: import("./agent-resolver.js").ResolvedAgentSpec[]): string {
    // Match by resolved spec name to original import ref
    for (let i = 0; i < spec.imports.length; i++) {
      if (i < resolvedImports.length && resolvedImports[i]!.spec.name === importName) {
        return spec.imports[i]!.ref;
      }
    }
    return `unknown:${importName}`;
  }

  private rewriteAgentYamlImportRefs(
    vendoredAgentYamlPath: string,
    agentVendorDir: string,
    importMappings: Array<{ originalRef: string; vendoredPath: string }>,
  ): void {
    if (!this.fs.exists(vendoredAgentYamlPath)) return;
    const content = this.fs.readFile(vendoredAgentYamlPath);
    const document = parseDocument(content);
    const rewrites = new Map(importMappings.map(mapping => {
      // Compute relative path from agent dir to vendored import dir
      const rel = nodePath.relative(agentVendorDir, mapping.vendoredPath).replace(/\\/g, "/");
      return [mapping.originalRef, `local:${rel}`];
    }));
    const rewriteRef = (field: Array<string | number>) => {
      const node = document.getIn(field, true);
      const ref = isAlias(node) ? node.resolve(document) : node;
      const localRef = isScalar(ref) && typeof ref.value === "string" ? rewrites.get(ref.value) : undefined;
      if (localRef !== undefined) document.setIn(field, localRef);
    };
    rewriteRef(["wraps", "ref"]);
    const imports = document.get("imports");
    if (isSeq(imports)) imports.items.forEach((_, index) => rewriteRef(["imports", index, "ref"]));
    this.fs.writeFile(vendoredAgentYamlPath, document.toString());
  }

  private rewriteRigSpecRefs(originalYaml: string, refRewrites: Map<string, string>): string {
    // Parse as raw object, rewrite agent_ref values, re-serialize
    const raw = RigSpecCodec.parse(originalYaml) as Record<string, unknown>;
    const pods = raw["pods"] as Array<Record<string, unknown>> | undefined;
    if (pods) {
      for (const pod of pods) {
        const members = pod["members"] as Array<Record<string, unknown>> | undefined;
        if (members) {
          for (const member of members) {
            const originalRef = member["agent_ref"] as string;
            const rewritten = refRewrites.get(originalRef);
            if (rewritten) {
              member["agent_ref"] = rewritten;
            }
          }
        }
      }
    }
    return RigSpecCodec.serialize(RigSpecSchema.normalize(raw as Record<string, unknown>));
  }
}
