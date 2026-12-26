import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

interface ReleaseResult {
  outcome?: string;
  release?: string | null;
  pending?: unknown;
  supported?: boolean;
  reason?: string;
  plan?: ReleaseResult;
  runtime?: unknown;
  rolledBack?: { from: string; to: string };
  explanation?: StudioWorkspaceExplanation;
  [key: string]: unknown;
}

export interface StudioWorkspaceOptions {
  /** The pinned SDK payload shipped with Core, not a user checkout. */
  sdkRoot: string;
  /** Instance-owned state, including config, extensions and retained generations. */
  workspace: string;
  releaseDescriptor: string;
  initialConfigFile: string;
  coreVersion: string;
  environment: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

/** What the SDK's files say about this workspace and this Core's payload; anything unreadable is absent. */
export interface StudioWorkspaceFacts {
  workspace: string;
  /** This Core's payload release. */
  release?: string;
  /** The workspace's installed release, and the release one step back. */
  installed?: string;
  previousRelease?: string;
  /** The SDK's rollback would switch exactly one step back: a kept previous, no staging, no recorded migration. */
  canRollBack: boolean;
  /** The releases this Core's payload upgrades from, and those the installed release upgrades from (compatibility.upgradeFrom). */
  upgradeFrom: string[];
  installedUpgradeFrom: string[];
  /** The SDK tool that wrote this layout, else the payload's. */
  tool: string;
  /** Kept generation folders of this payload's release that `current` does not point to. */
  kept: string[];
}

export interface StudioWorkspaceExplanation { reason: string; command?: string }

async function readStudioWorkspace(
  options: Pick<StudioWorkspaceOptions, "sdkRoot" | "workspace" | "releaseDescriptor">,
): Promise<StudioWorkspaceFacts> {
  const read = (file: string) => fs.readFile(file, "utf8").then(text => JSON.parse(text) as Record<string, unknown>, () => undefined);
  const text = (value: unknown) => typeof value === "string" && value ? value : undefined;
  const upgradeFrom = (descriptor: unknown) => {
    const from = (descriptor as { compatibility?: { upgradeFrom?: unknown } } | undefined)?.compatibility?.upgradeFrom;
    return Array.isArray(from) ? from.filter((release): release is string => typeof release === "string") : [];
  };
  // The SDK records real paths; compare under the same.
  const workspace = await fs.realpath(options.workspace).catch(() => path.resolve(options.workspace));
  const state = path.join(workspace, ".studio-release"), releases = path.join(state, "releases");
  const payload = await read(options.releaseDescriptor), release = text(payload?.release);
  const installed = await read(path.join(state, "installed.json"));
  const previous = text(installed?.previous);
  const previousRelease = previous?.startsWith(releases + path.sep) ? text((await read(path.join(previous, "installed.json")))?.release) : undefined;
  const pending = await fs.lstat(path.join(state, "pending.json")).then(() => true, () => false);
  const current = await fs.realpath(path.join(state, "current")).catch(() => undefined);
  const kept = release ? (await fs.readdir(releases).catch(() => [] as string[]))
    .filter(name => name.startsWith(`${release}-`) && /^[0-9a-f]{12}$/.test(name.slice(release.length + 1)))
    .map(name => path.join(releases, name)).filter(generation => generation !== current) : [];
  const tool = await fs.realpath(path.join(state, "current/studioSdk/tools/studio-release.mjs"))
    .catch(() => path.join(options.sdkRoot, "tools/studio-release.mjs"));
  return { workspace, release, installed: text(installed?.release), previousRelease, tool, kept,
    upgradeFrom: upgradeFrom(payload), installedUpgradeFrom: upgradeFrom(installed?.descriptor),
    canRollBack: !!text(installed?.release) && !!previousRelease && !pending && Array.isArray(installed?.migrations) && installed.migrations.length === 0 };
}

/** Plain words for a workspace Core could not prepare, and the one command that fixes it when there is one. */
export function explainStudioWorkspace(result: ReleaseResult, facts: StudioWorkspaceFacts, now = new Date()): StudioWorkspaceExplanation {
  const errors = Array.isArray(result.errors) ? result.errors.map(String) : [];
  // A newer Core put Studio here: a component would go back a version, or, with the same components, the SDK says only that
  // there is no upgrade edge, and the installed release's own descriptor upgrades from this Core's.
  const edge = `No supported upgrade edge from ${facts.installed}.`;
  const newer = errors.some(error => error.startsWith("Would downgrade")) || (!!facts.release
    && errors.includes(edge) && facts.installedUpgradeFrom.includes(facts.release));
  if (result.supported === false && facts.installed && facts.release && newer) {
    const reason = `Studio here was upgraded to ${facts.installed} by a newer OpenRig Core; this Core ships ${facts.release} and does not downgrade it. Reinstall the newer Core`;
    // Every other blocker the SDK reports stays beside that reason: a code rollback changes only the release, never configuration.
    const others = errors.filter(error => error !== edge && !error.startsWith("Would downgrade")).join(" ");
    const also = others ? ` The Studio SDK also reports: ${others}` : "";
    // One step back fixes it when it lands on a release this Core upgrades from; Core retries Studio until it starts.
    return facts.canRollBack && facts.upgradeFrom.includes(facts.previousRelease!)
      ? { reason: `${reason}, or roll Studio's code back one step, to ${facts.previousRelease}. `
          + (others ? `That changes only the code's release.${also}` : `Core keeps trying Studio, and then upgrades it to ${facts.release} by itself.`),
        command: `node "${facts.tool}" rollback --workspace "${facts.workspace}"` }
      : { reason: `${reason}.${also}` };
  }
  if (result.reason?.startsWith("This code generation already exists") && facts.release) {
    const reason = `A Studio code folder for ${facts.release} already exists here, so the Studio SDK refused to create it again.`;
    if (facts.kept.length !== 1) return { reason };
    const aside = `${facts.kept[0]}.kept-${now.toISOString().replace(/[-:]/g, "").slice(0, 13)}Z`;
    return { reason: `${reason} Move that folder aside and restart Core.`, command: `mv "${facts.kept[0]}" "${aside}" && rig daemon stop && rig daemon start` };
  }
  return { reason: result.reason || errors.join(" ") || `Studio workspace is not ready (${result.outcome ?? "no outcome"}).` };
}

/** Uses the SDK's executor, with no second journal or lock. Only a checkpoint seen by
 * the first inspect is returned early; the SDK may reconcile one appearing later. */
export async function prepareStudioWorkspace(options: StudioWorkspaceOptions): Promise<ReleaseResult> {
  const run = async (verb: string, args: string[] = [], tool = path.join(options.sdkRoot, "tools/studio-release.mjs")): Promise<ReleaseResult> => {
    options.signal?.throwIfAborted();
    const command = [tool, verb, "--workspace", options.workspace, ...args];
    let stdout: string;
    try {
      ({ stdout } = await execute(process.execPath, command, {
        env: options.environment, signal: options.signal, timeout: 120_000, maxBuffer: 16 * 1024 * 1024,
      }));
    } catch (error) {
      const failed = error as Error & { stdout?: string; killed?: boolean };
      // Timeout leaves the write outcome unknown; inspect its actual effect before another call.
      if (failed.killed || !failed.stdout) {
        return { outcome: "unknown", reason: "Studio workspace command did not finish; inspect the existing SDK checkpoint before retrying." };
      }
      stdout = failed.stdout;
    }
    try { return JSON.parse(stdout) as ReleaseResult; }
    catch { return { outcome: "unknown", reason: "Studio workspace command returned no readable receipt; inspect the existing SDK checkpoint before retrying." }; }
  };

  const prepare = async (again: boolean): Promise<ReleaseResult> => {
    const observed = await run("inspect");
    if (observed.outcome === "unknown" || observed.pending) return observed;
    const plan = await run("plan", ["--release", options.releaseDescriptor, "--core-version", options.coreVersion, "--keep-local"]);
    if (plan.supported !== true) {
      // A newer Core kept this Core's own release one step back: the SDK's own rollback restores it, once.
      const facts = again ? undefined : await readStudioWorkspace(options);
      if (!facts?.canRollBack || facts.previousRelease !== facts.release) return plan;
      const back = await run("rollback", [], facts.tool);
      if (back.outcome !== "done" || back.release !== facts.release) {
        return { ...back, outcome: "unknown", reason: back.reason ?? `Studio rollback did not restore ${facts.release}; inspect the current pointer before retrying.` };
      }
      return { ...await prepare(true), rolledBack: { from: facts.installed!, to: facts.release! } };
    }
    const result = await run(observed.release ? "apply" : "create", ["--release", options.releaseDescriptor,
      "--core-version", options.coreVersion, "--keep-local",
      ...(observed.release ? [] : ["--config", options.initialConfigFile])]);
    if (result.plan?.runtime !== undefined || result.runtime !== undefined) return result;
    // A plan-less SDK receipt stays authoritative; this is only the earlier comparison.
    return { ...result, preflightRuntimeAdvisory: { runtime: plan.runtime, explanation: plan.explanation } };
  };

  const result = await prepare(false);
  if (result.outcome === "done" || result.outcome === "noop") return result;
  return { ...result, explanation: explainStudioWorkspace(result, await readStudioWorkspace(options)) };
}
