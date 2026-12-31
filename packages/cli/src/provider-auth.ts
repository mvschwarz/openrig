import path from "node:path";
import { randomBytes } from "node:crypto";
import { parse as parseToml } from "smol-toml";
import { resolveCodexHome } from "./lib/codex-auth.js";

export interface ProviderAuthDeps {
  /** forceKill: end the command with SIGKILL at its timeout (an interactive shell ignores the default SIGTERM). */
  exec: (cmd: string, opts?: { timeoutMs?: number; forceKill?: boolean }) => string;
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

/** The person's login shell, when it's one whose `-lic` reads its startup files as a new terminal does: an absolute path to bash, zsh,
 *  sh, ksh or dash, with nothing in it a shell would read as more than a path. null otherwise, and then nothing more is run. */
export function loginShellOf(env: NodeJS.ProcessEnv): string | null {
  const shell = env.SHELL;
  if (typeof shell !== "string" || !/^\/[A-Za-z0-9._/-]{1,200}$/.test(shell)) return null;
  return ["bash", "zsh", "sh", "ksh", "dash"].includes(path.basename(shell)) ? shell : null;
}
const LOGIN_SHELL_MS = 15_000;

/** What a new terminal said when asked, as its login shell: signed in; "not-signed-in" only when claude ran there and exited non-zero;
 *  "timed-out" when no complete status line came in LOGIN_SHELL_MS; "not-asked" when there was no shell to ask (one this doesn't know), or claude
 *  didn't run there: the shell couldn't start, a startup file exited before the command, or claude couldn't be run (126 or 127).
 *  Claude's answer is the line the command prints only after `claude auth status` returns, with claude's own exit status and a nonce made
 *  for this one check, so a startup file's ordinary output isn't read as it. The shell's own exit status is never taken as claude's: a
 *  startup file that exits 0 or 1 says nothing. */
type NewTerminal = "signed-in" | "not-signed-in" | "timed-out" | "not-asked";
function askNewTerminal(deps: ProviderAuthDeps, env: NodeJS.ProcessEnv): NewTerminal {
  const shell = loginShellOf(env);
  if (!shell) return "not-asked";
  const mark = `openrig-claude-status-${randomBytes(8).toString("hex")}`;
  let out = "", timedOut = false;
  try {
    // exec: the login shell replaces sh, so the timeout's signal reaches it on any /bin/sh.
    // claude's own output goes nowhere (only the status line is read), so the shell is the one thing holding the pipe; at the timeout it's
    // killed outright, since an interactive shell ignores SIGTERM: a startup file that never ends, or a claude that hangs, still ends here.
    // claude's status is kept first, then the line starts on its own: a startup file's output with no newline at its end can't run into it.
    out = String(deps.exec(`exec ${shell} -lic 'claude auth status >/dev/null 2>&1; openrig_status=$?; echo; echo ${mark}=$openrig_status' </dev/null`, { timeoutMs: LOGIN_SHELL_MS, forceKill: true }) ?? "");
  } catch (err) {
    // execSync's error: a timeout is ETIMEDOUT with its signal; otherwise what the command printed before the shell exited. Either way
    // what it printed is read first: a timeout can come after claude answered (something a startup file left running holds the output).
    const e = err as { code?: unknown; stdout?: unknown };
    timedOut = e.code === "ETIMEDOUT";
    out = typeof e.stdout === "string" ? e.stdout : e.stdout instanceof Buffer ? e.stdout.toString("utf8") : "";
  }
  const said = new RegExp(`(?:^|\\n)${mark}=(\\d{1,3})\\s*$`, "m").exec(out);
  // No complete status line: a timeout didn't answer; otherwise claude never ran, since the shell didn't reach the command.
  if (!said) return timedOut ? "timed-out" : "not-asked";
  const status = Number(said[1]);
  return status === 0 ? "signed-in" : status === 126 || status === 127 ? "not-asked" : "not-signed-in";
}
/** The fix inside Claude Code's tool (CLAUDECODE=1), where a token sign-in can't be seen here, by what the new terminal said: a claim
 *  about it only where it was asked and answered. The token step reaches both this check and the seats, or a stored login does. */
const insideClaudeFix = (said: Exclude<NewTerminal, "signed-in">): string => {
  const login = "Otherwise, run `claude auth login` (or open `claude` once), then run `rig setup` again.";
  const token = "If you signed in with a token (claude setup-token), Claude Code doesn't pass it to the commands it runs";
  if (said === "not-signed-in") return "Claude Code isn't signed in here or in a new terminal on this machine, which is where your team's agents start. "
    + `${token}. In your own terminal, add \`export CLAUDE_CODE_OAUTH_TOKEN=<your token>\` to your shell's startup file (the one a new terminal reads: ~/.zshrc for zsh; for bash, the first of ~/.bash_profile, ~/.bash_login or ~/.profile that you already have, or ~/.bashrc if that file sources it), then run \`rig setup\` again. ${login}`;
  if (said === "timed-out") return "Claude Code isn't signed in here. A new terminal on this machine, which is where your team's agents start, didn't answer in 15 s, "
    + `so whether it's signed in there isn't known. ${token}: in your own terminal, check that your shell's startup file (the one a new terminal reads: ~/.zshrc for zsh; for bash, the first of ~/.bash_profile, ~/.bash_login or ~/.profile that you already have, or ~/.bashrc if that file sources it) has `
    + `\`export CLAUDE_CODE_OAUTH_TOKEN=<your token>\`, then run \`rig setup\` there. ${login}`;
  return `Claude Code isn't signed in here. ${token}: run \`rig setup\` from your own terminal instead, after adding \`export CLAUDE_CODE_OAUTH_TOKEN=<your token>\` `
    + `to your shell's startup file if it isn't there, so your team's agents get it too. ${login}`;
};

export function checkClaudeAuth(deps: ProviderAuthDeps, installed: boolean): ProviderCheck {
  if (installed) {
    try {
      deps.exec("claude auth status");
      return { name: "claude_auth", status: "pass", message: "Claude Code authentication available." };
    } catch (err) {
      const env = deps.env ?? process.env;
      // The team's seats start in new terminals, whose shells read the person's startup files: a token exported there
      // (CLAUDE_CODE_OAUTH_TOKEN, from claude setup-token) reaches them, even when the terminal running this can't see it, as
      // inside Claude Code, which never passes that token to the commands it runs. So ask once more as a new terminal would.
      // Nothing here reads the token: the shell sets it for claude, which says only whether it's signed in.
      const said = askNewTerminal(deps, env);
      if (said === "signed-in") return { name: "claude_auth", status: "pass",
        message: "Claude Code is signed in for new terminals on this machine (your shell's startup files sign it in), which is where your team's agents start." };
      return {
        name: "claude_auth",
        status: "fail",
        message: `Claude Code is installed but not ready to launch: ${(err as Error).message}`,
        reason: "Claude Code seats cannot launch until the Claude CLI is logged in and usable.",
        fix: env.CLAUDECODE === "1" ? insideClaudeFix(said)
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
