import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { resolveCodexHome } from "./lib/codex-auth.js";

export interface ProviderAuthDeps {
  exec: (cmd: string) => string;
  readFile: (path: string) => string | null;
  env?: NodeJS.ProcessEnv;
}

export interface ProviderCheck {
  name: string;
  status: "pass" | "fail" | "skipped";
  message: string;
  reason?: string;
  fix?: string;
}

/** Issue #194 — how the Codex provider selected in `$CODEX_HOME/config.toml`
 *  authenticates. Only an explicit provider entry with
 *  `requires_openai_auth = false` and an `env_key` uses its credential
 *  variable; every unresolved case keeps the OpenAI login check. Other Codex
 *  config layers are not resolved here. The daemon's kernel probe
 *  (`selectCodexProviderAuth` in kernel-boot.ts) carries the same rule. */
export type CodexProviderAuth =
  | { kind: "openai-login"; unresolved?: string }
  | { kind: "env-key"; providerId: string; envKey: string };

export function selectCodexProviderAuth(configToml: string | null): CodexProviderAuth {
  if (configToml === null) return { kind: "openai-login" };
  let config: Record<string, unknown>;
  try {
    config = parseToml(configToml) as Record<string, unknown>;
  } catch {
    return { kind: "openai-login", unresolved: "config.toml could not be parsed" };
  }
  if (Object.hasOwn(config, "profile")) {
    return { kind: "openai-login", unresolved: "config.toml selects a legacy profile, which is not resolved here" };
  }
  const providerId = config["model_provider"];
  const providers = config["model_providers"];
  if (typeof providerId !== "string" || !providers || typeof providers !== "object" || !Object.hasOwn(providers, providerId)) {
    return { kind: "openai-login" };
  }
  const entry = (providers as Record<string, unknown>)[providerId];
  if (!entry || typeof entry !== "object") return { kind: "openai-login" };
  const { requires_openai_auth: requiresOpenAiAuth, env_key: envKey } = entry as Record<string, unknown>;
  if (requiresOpenAiAuth !== false || typeof envKey !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(envKey)) {
    return { kind: "openai-login" };
  }
  return { kind: "env-key", providerId, envKey };
}

export function checkClaudeAuth(deps: ProviderAuthDeps, installed: boolean): ProviderCheck {
  if (installed) {
    try {
      deps.exec("claude auth status");
      return { name: "claude_auth", status: "pass", message: "Claude Code authentication available." };
    } catch (err) {
      return {
        name: "claude_auth",
        status: "fail",
        message: `Claude Code is installed but not ready to launch: ${(err as Error).message}`,
        reason: "Claude Code seats cannot launch until the Claude CLI is logged in and usable.",
        // Inside Claude Code's tool (CLAUDECODE=1), a token sign-in (CLAUDE_CODE_OAUTH_TOKEN) isn't passed to the commands it
        // runs, so it can't be seen here: the person runs setup in their own terminal. A daemon the agent already started lacks the
        // token too, so the words say to stop it first (rig daemon start refuses a running one). Nothing reads or asks for the token.
        fix: (deps.env ?? process.env).CLAUDECODE === "1"
          ? "If you signed in with a token, it isn't visible to commands Claude Code runs (Claude Code doesn't pass that token to them): "
            + "run `rig setup` in your own terminal, where your token is set, with the options you used here (such as --providers or --no-herdr), so it "
            + "checks and installs only what you chose. Then restart the daemon the way it's started, keeping its listener and bearer settings: through "
            + "its service if systemd or launchd runs it, with the token in that service's environment, or with `rig daemon stop` and `rig daemon start` "
            + "from that terminal (the team's agents keep running). Seats get the token when your shell's startup files export it; if you set it "
            + "only in that terminal, also add CLAUDE_CODE_OAUTH_TOKEN to the daemon's `recovery.provider_auth_env_allowlist` before starting it, so it "
            + "passes the token to every seat. It's a comma list: keep the names already there. If OPENRIG_RECOVERY_PROVIDER_AUTH_ENV_ALLOWLIST is set "
            + "where the daemon starts, that list wins, so add the name there; otherwise `rig config get recovery.provider_auth_env_allowlist` shows the "
            + "saved names, and `rig config set recovery.provider_auth_env_allowlist <those names>,CLAUDE_CODE_OAUTH_TOKEN` adds it. Claude seats that "
            + "were already running get the token only once relaunched. This reaches seats on their default Claude login: a seat with its own account "
            + "home signs in through that account and doesn't take the shared token, so sign it in there. Before you stop the daemon, check that the terminal you'll start it from "
            + "also has the other credentials your seats use (the allowlist's other names): a daemon passes only what its own terminal has. "
            + "If you haven't signed in, run `claude auth login` "
            + "or open `claude` once, then rerun `rig setup`."
          : "Run `claude auth login` or open `claude` once to complete authentication, then rerun `rig setup`.",
      };
    }
  } else {
    return {
      name: "claude_auth",
      status: "skipped",
      message: "Skipped: Claude Code is not installed.",
      reason: "Authentication cannot be checked until the Claude Code CLI is installed.",
    };
  }
}

export function checkCodexAuth(deps: ProviderAuthDeps, installed: boolean): ProviderCheck {
  if (installed) {
    const env = deps.env ?? process.env;
    const codexAuth = selectCodexProviderAuth(deps.readFile(path.join(resolveCodexHome(env).codexHome, "config.toml")));
    if (codexAuth.kind === "env-key") {
      if (env[codexAuth.envKey]?.trim()) {
        return {
          name: "codex_auth",
          status: "pass",
          message: `Codex provider "${codexAuth.providerId}" does not use an OpenAI login, and its credential variable ${codexAuth.envKey} is set. This confirms a local credential is available, not that the provider accepts it or that managed seats receive it.`,
        };
      } else {
        return {
          name: "codex_auth",
          status: "fail",
          message: `Codex provider "${codexAuth.providerId}" needs ${codexAuth.envKey}, which is not set in this environment.`,
          reason: "Codex seats using this provider cannot authenticate without that variable.",
          fix: `Export ${codexAuth.envKey} in the environment that runs rig setup and the OpenRig daemon, then rerun \`rig setup\`.`,
        };
      }
    } else {
      try {
        deps.exec("codex login status");
        return { name: "codex_auth", status: "pass", message: "Codex authentication available." };
      } catch (err) {
        const unresolved = codexAuth.unresolved ? ` (${codexAuth.unresolved}, so the OpenAI login was checked)` : "";
        return {
          name: "codex_auth",
          status: "fail",
          message: `Codex is installed but not ready to launch${unresolved}: ${(err as Error).message}`,
          reason: "Codex seats cannot launch until the Codex CLI is logged in and usable.",
          fix: "Run `codex login` and complete authentication, then rerun `rig setup`.",
        };
      }
    }
  } else {
    return {
      name: "codex_auth",
      status: "skipped",
      message: "Skipped: Codex is not installed.",
      reason: "Authentication cannot be checked until the Codex CLI is installed.",
    };
  }
}

/** Read-only checks: neither installs a CLI nor starts a login or agent session. */
export function checkProviderReadiness(deps: ProviderAuthDeps, selected = ""): ProviderCheck[] {
  const checks: ProviderCheck[] = [];
  const missing = new Set<string>();
  for (const [command, label, auth] of [
    ["claude", "Claude Code", checkClaudeAuth],
    ["codex", "Codex", checkCodexAuth],
  ] as const) {
    if (selected && !selected.split(",").includes(command)) {
      for (const suffix of ["install", "auth"]) checks.push({
        name: `${command}_${suffix}`, status: "skipped", message: `Not selected: ${label} checks are skipped.`,
        reason: `Doctor follows provider.selected=${selected}. Set it with rig setup --providers claude,codex for both runtimes; if OPENRIG_PROVIDER_SELECTED is set, change it instead because it overrides configuration.`,
      });
      continue;
    }
    let installed = false;
    try {
      deps.exec(`${command} --version`);
      installed = true;
      checks.push({ name: `${command}_install`, status: "pass", message: `${label} available.` });
    } catch (error) {
      const notFound = (error as { status?: number } | null)?.status === 127;
      if (notFound) missing.add(`${command}_install`);
      checks.push({
        name: `${command}_install`, status: "fail", message: notFound ? `${label} not found.` : `${label} version check failed.`,
        reason: `${label} authentication cannot be checked until its CLI responds to the version probe.`,
        fix: "Run `rig setup` to install the runtime, then rerun `rig doctor`.",
      });
    }
    checks.push(auth(deps, installed));
  }
  // With no saved choice, reuse the CLI probes: an absent optional runtime is not a failure when another is available.
  if (!selected && checks.some(check => check.name.endsWith("_install") && check.status === "pass")) {
    return checks.map((check): ProviderCheck => missing.has(check.name)
      ? { name: check.name, status: "skipped", message: `Skipped: ${check.message}`,
        reason: "With no provider choice recorded, doctor checks the runtimes available on this machine." }
      : check);
  }
  return checks;
}
