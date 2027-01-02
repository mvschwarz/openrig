// OPR.0.4.1.29 — `rig auth <verb> [--runtime codex]`: CLI-LOCAL / daemon-free auth-profile management.
// Capability-grouped with runtime as an orthogonal flag (NOT `rig codex-auth`, NOT a `rig codex` noun)
// per conventions/cli-read-command-grammar. Every line printed here is built ONLY from the structured,
// non-secret result fields of the secret-safe lib — a token value can never reach stdout/stderr.
import { Command, Option } from "commander";
import { userInfo } from "node:os";
import nodePath from "node:path";
import {
  resolveCodexHome,
  authStatus,
  authList,
  authSave,
  authLogin,
  authSwitch,
  authSignOut,
  authValidate,
  authSeatSet,
  authSeatsList,
  authSeatShow,
  authSeatsReport,
  SEAT_REGISTRY_DISCLAIMER,
  type CodexAuthPaths,
} from "../lib/codex-auth.js";
import { localSelfHostId, originFor, runOnSshHost, type RunOnHostDeps } from "../lib/run-on-host.js";
import { realDeps } from "./daemon.js";
import { markNeedsNoDaemon } from "../selected-home.js";

export interface AuthCommandDeps {
  /** env source (default process.env) — tests point CODEX_HOME at a fixture. */
  env?: NodeJS.ProcessEnv;
  /** login-state probe (default: real `codex login status`, exit-code-only). Injectable for tests. */
  loginStatus?: (codexHome: string) => "logged_in" | "not_logged_in" | "unavailable";
  /** clock for seats set updated_ts (default new Date().toISOString()). */
  now?: () => string;
  /** `--host`: the host registry and the SSH runner (tests inject both). */
  host?: RunOnHostDeps;
}

/** The OS account this command runs as: with --host, the host entry's user on that machine. */
function accountName(): string {
  try { return userInfo().username; } catch { return "unknown"; }
}

/** A word a person can paste into a shell as it is: quoted only when it needs to be. A ~ is quoted, so their shell
 * doesn't expand it to their own home. */
function shellWord(value: string): string {
  return /^[\w./:@%+=-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function fail(reason: string): void {
  console.error(`rig auth: ${reason}`);
  process.exitCode = 1;
}

// MVP supports only --runtime codex. Other runtimes are the SAME surface with a different flag
// (future); reject non-codex now with a clear message rather than silently treating it as codex.
function ensureRuntime(runtime: string): boolean {
  if (runtime !== "codex") {
    fail(`unsupported_runtime ${runtime} (MVP supports: codex)`);
    return false;
  }
  return true;
}

const WITHOUT_LOCK_NOTE = "note: another command may be saving this profile; this save didn't wait for it to finish, so check which login the profile holds.";

export function authCommand(depsOverride?: AuthCommandDeps): Command {
  const env = depsOverride?.env ?? process.env;
  // A named home is resolved against this process's folder (over SSH, the entry's login folder), so the home printed is
  // the one acted on.
  const paths = (codexHome?: string): CodexAuthPaths => resolveCodexHome(codexHome ? { ...env, CODEX_HOME: nodePath.resolve(codexHome) } : env);
  const withRuntime = (c: Command): Command => c.option("--runtime <runtime>", "Runtime axis (MVP: codex)", "codex");
  // Slice 18: the commands that move a Codex home act on a named home, here or on another registered machine.
  const withHome = (c: Command): Command => c
    .option("--codex-home <dir>", "The Codex home to act on (default: CODEX_HOME, else ~/.codex)")
    .option("--host <id>", "Run it on this registered machine instead, over its SSH entry, as this seat");
  type HomeOpts = { runtime: string; codexHome?: string; host?: string };
  const onHost = async (verb: string, args: string[], opts: HomeOpts, stream = false) => {
    const seat = (env.OPENRIG_SESSION_NAME ?? env.RIGGED_SESSION_NAME)?.trim() || undefined;
    const origin = await originFor(seat, depsOverride?.host?.selfHostId ?? (() => localSelfHostId(realDeps())));
    const home = opts.codexHome ? ["--codex-home", opts.codexHome] : [];
    // The read to run before repeating it names only what was given: without --codex-home, that machine's own default.
    const homeFlag = opts.codexHome ? ` --codex-home ${shellWord(opts.codexHome)}` : "";
    await runOnSshHost(opts.host!, `auth ${verb}`, ["auth", verb, ...args, "--runtime", opts.runtime, ...home], {
      origin,
      // A switch or a save changes that home; status and list only read.
      ...(verb === "switch" ? { changes: { check: `rig auth status --host ${shellWord(opts.host!)}${homeFlag}`, note: "A switch copies the same saved profile again if repeated." } } : {}),
      ...(verb === "save" ? { changes: { check: `rig auth list --host ${shellWord(opts.host!)}${homeFlag}`, note: "It lists the profile names in that home; a name there doesn't show whether this save ran, replaced a profile, or which login it holds. A repeated save copies that home's login as it is then, which may have changed since, and replaces a profile of the same name." } } : {}),
      // #3628: the sign-in goes on on that machine until it is reconciled there; a rerun reconciles it before signing in again.
      ...(verb === "login" ? { changes: { check: `rig auth list --host ${shellWord(opts.host!)}${homeFlag}`, note: "That machine stops this attempt's sign-in once it notices the connection is gone and saves its login if it had one; rig auth login with the same profile and home reconciles that attempt first, before it starts another." } } : {}),
      ...(stream ? { stream: true } : {}),
    }, depsOverride?.host);
  };

  // CLI-local: no auth command needs an OpenRig daemon (they work on a Codex home, and login starts the Codex CLI), so
  // each runs for a selected home that names no daemon (#5755). With --host it runs on another machine, where the same
  // holds.
  const auth = markNeedsNoDaemon(new Command("auth").description(
    "Manage agent auth profiles (CLI-local; runtime via --runtime). Tokens are never printed, logged, or stored.",
  ));

  withHome(withRuntime(auth.command("status")))
    .description("Auth-file presence + login state (no secrets).")
    .action(async (opts: HomeOpts) => {
      if (!ensureRuntime(opts.runtime)) return;
      if (opts.host) return onHost("status", [], opts);
      const r = authStatus(paths(opts.codexHome), { loginStatus: depsOverride?.loginStatus });
      console.log(`codex_home: ${r.codexHome}`);
      console.log(`codex_home_present: ${r.codexHomePresent ? "yes" : "no"}`);
      console.log(`active_auth_present: ${r.activeAuthPresent ? "yes" : "no"}`);
      console.log(`active_auth_mode: ${r.activeAuthMode ?? "n/a"}`);
      console.log(`active_auth_mode_safe: ${r.activeAuthModeSafe}`);
      console.log(`saved_profiles: ${r.profileCount}`);
      console.log(`login_status: ${r.loginStatus}`);
    });

  withHome(withRuntime(auth.command("list")))
    .description("List saved profiles by name.")
    .action(async (opts: HomeOpts) => {
      if (!ensureRuntime(opts.runtime)) return;
      if (opts.host) return onHost("list", [], opts);
      for (const name of authList(paths(opts.codexHome))) console.log(name);
    });

  withHome(withRuntime(auth.command("save <profile>")))
    .description("Snapshot the active auth state into a named profile (file copy; contents never echoed).")
    .addHelpText("after", `
It copies the home's active login (auth.json) as it is now. It replaces a profile of the same name, and says so
(replaced_profile). It waits briefly for another command saving that profile, and a note says if it went ahead without it.
It starts no sign-in, activates nothing and restarts no seat: rig auth switch activates a profile.
A home whose config.toml keeps the login in the OS keyring (cli_auth_credentials_store) has no auth.json to save.
On Windows it saves only a login file that your account owns, or that the Administrators group owns when you run it in an
administrator shell. Otherwise it names the owner and how to change it.

With --host, the save runs on that machine, over its SSH entry, as the entry's user, and saves that machine's login there.
Without --codex-home it uses that user's default Codex home there (its CODEX_HOME, else ~/.codex), the home
rig auth status --host <id> shows; --codex-home names another. Only the command and its output cross the connection;
the login stays on that machine.`)
    .action(async (profile: string, opts: HomeOpts) => {
      if (!ensureRuntime(opts.runtime)) return;
      if (opts.host) return onHost("save", [profile], opts);
      const home = paths(opts.codexHome);
      const r = authSave(home, profile);
      if (!r.ok) {
        return fail(r.store ? `${r.reason} (no auth.json in ${home.codexHome}, whose config.toml sets cli_auth_credentials_store = "${r.store}": Codex may keep this login in the OS keyring, which rig auth doesn't read)` : r.detail ? `${r.reason} (${r.detail})` : r.reason);
      }
      console.log(`codex_home: ${home.codexHome}`);
      console.log(`user: ${accountName()}`);
      console.log(`saved_profile: ${r.name}`);
      console.log(`replaced_profile: ${r.replaced ? "yes" : "no"}`);
      console.log(`profile_path: ${r.path}`);
      console.log(`profile_mode: ${r.mode}`);
      if (r.withoutLock) console.log(WITHOUT_LOCK_NOTE);
    });

  withHome(withRuntime(auth.command("login <profile>")))
    .description("Sign in to Codex in a fresh home of its own and save that login as a named profile (activates nothing).")
    .option("--timeout <seconds>", "How long to wait for the sign-in (default: 960; Codex gives up after 15 minutes)")
    .addOption(new Option("--via-host <id>", "Run for another machine's rig auth login --host <id>: the switch it names carries --host").hideHelp())
    .addHelpText("after", `
It signs in inside a fresh home that belongs to this attempt, inside the Codex home (<home>/auth-login/<id>/, 0700),
asking Codex to keep that login in a file, and shows only the verification link and one-time code. Once the sign-in is
done it copies only that attempt's login into the named profile, with rig auth save's protections, and removes the
attempt. The home's active login, its configuration and its running seats stay as they are: rig auth switch activates
the profile. A profile of the same name is replaced, and it says so before the code; one that changes while it waits
isn't overwritten, and the staged login is kept for you to decide. It waits briefly for another command saving that
profile; if it goes ahead without it, a note says so and the staged login is kept too. A login an earlier run left is
reconciled first.

With --host, it runs on that machine, over its SSH entry, and the sign-in, its login and Codex's own output stay there.
What comes back is this command's output from there: the link, the code and the result, including that machine's Codex
home, account name, profile path, the switch to activate it and, when one is kept, the staged login's folder. Without
--codex-home it uses that user's default Codex home there.`)
    .action(async (profile: string, opts: HomeOpts & { timeout?: string; viaHost?: string }) => {
      if (!ensureRuntime(opts.runtime)) return;
      const timeoutSeconds = opts.timeout === undefined ? undefined : Number(opts.timeout);
      if (timeoutSeconds !== undefined && (!Number.isInteger(timeoutSeconds) || timeoutSeconds <= 0)) {
        return fail("--timeout takes a whole number of seconds");
      }
      // Node's timers hold at most 2^31-1 ms; a longer one fires at once and would stop the sign-in straight away.
      if (timeoutSeconds !== undefined && timeoutSeconds * 1000 > 2_147_483_647) {
        return fail("--timeout takes at most 2147483 seconds");
      }
      // The machine it runs on names its own switch with --host (B1), since that's where the profile is.
      if (opts.host) {
        return onHost("login", [profile, "--via-host", opts.host, ...(opts.timeout ? ["--timeout", opts.timeout] : [])], opts, true);
      }
      const home = paths(opts.codexHome);
      console.log(`codex_home: ${home.codexHome}`);
      console.log(`user: ${accountName()}`);
      console.log(`profile: ${profile}`);
      // Ctrl-C, the end of the connection that runs it (a write that fails) or a stop stop this attempt's sign-in, which
      // is then reconciled.
      const stop = new AbortController();
      const abort = () => stop.abort();
      const onWriteError = (error: NodeJS.ErrnoException) => { if (error.code === "EPIPE") abort(); };
      process.stdout.on("error", onWriteError);
      const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
      for (const signal of signals) process.once(signal, abort);
      // A heartbeat only where nobody reads a terminal (over SSH): a dropped connection then shows up as a failed write.
      const heartbeat = !process.stdout.isTTY;
      try {
        const r = await authLogin(home, profile, {
          env,
          signal: stop.signal,
          ...(timeoutSeconds !== undefined ? { timeoutMs: timeoutSeconds * 1000 } : {}),
          onProgress: (event) => {
            if (event.state === "replaces") console.log(`note: ${event.note}`);
            else if (event.state === "waiting") {
              console.log(`verification_url: ${event.verificationUrl}`);
              console.log(`user_code: ${event.userCode}`);
              console.log("state: waiting for the sign-in");
            } else if (event.state === "heartbeat" && heartbeat) console.log("state: waiting for the sign-in");
            else if (event.state === "signed_in") console.log("state: signed in");
            else if (event.state === "earlier_attempt") {
              console.log(`earlier_attempt: ${event.name ?? "unnamed"} ${event.outcome}${event.attemptDir ? ` (kept: ${event.attemptDir})` : ""}`);
              if (event.detail) console.log(`note: ${event.detail}`);
              if (event.withoutLock) console.log(WITHOUT_LOCK_NOTE);
            }
          },
        });
        console.log(`outcome: ${r.outcome}${r.fromEarlierAttempt ? " (an earlier attempt's sign-in)" : ""}`);
        if (r.reason) console.log(`reason: ${r.reason}`);
        if (r.detail) console.log(`note: ${r.detail}`);
        if (r.outcome === "saved") {
          console.log(`saved_profile: ${r.name}`);
          console.log(`replaced_profile: ${r.replaced ? "yes" : "no"}`);
          if (r.profilePath) console.log(`profile_path: ${r.profilePath}`);
          const via = opts.viaHost ? ` --host ${shellWord(opts.viaHost)}` : "";
          console.log(`activate_with: rig auth switch ${shellWord(r.name)}${via} --codex-home ${shellWord(home.codexHome)}`);
          if (r.storeNote) console.log(`note: ${r.storeNote}`);
          console.log("note: Nothing was activated and no seat was restarted.");
          if (r.withoutLock) console.log(WITHOUT_LOCK_NOTE);
          if (r.withoutLock && r.attemptDir) {
            console.log(`note: This sign-in's login is kept as well; a later rig auth login here removes it once it can take the profile's lock and the profile holds it: ${r.attemptDir}`);
          } else if (r.attemptDir) {
            console.log(`note: The sign-in's own folder couldn't be removed; a later rig auth login here removes it once it can take the profile's lock and the profile holds its login: ${r.attemptDir}`);
          }
          return;
        }
        if (r.attemptDir) console.log(`staged_login: ${r.attemptDir}`);
        process.exitCode = 1;
      } finally {
        process.stdout.off("error", onWriteError);
        for (const signal of signals) process.off(signal, abort);
      }
    });

  withHome(withRuntime(auth.command("switch <profile>")))
    .description("Restore saved credential bytes (sign-in is unverified).")
    .addHelpText("after", `
With --host, the switch runs on that machine, over its SSH entry, and copies a profile already saved there; name the
home with --codex-home (rig auth status --host <id> shows the home it would use). Only the command and its output
cross the connection.`)
    .action(async (profile: string, opts: HomeOpts) => {
      if (!ensureRuntime(opts.runtime)) return;
      if (opts.host && !opts.codexHome) {
        return fail(`switch --host needs --codex-home: name the home on ${opts.host} (rig auth status --host ${opts.host} shows the home it would use)`);
      }
      if (opts.host) return onHost("switch", [profile], opts);
      const r = authSwitch(paths(opts.codexHome), profile);
      if (!r.ok) return fail(r.reason);
      console.log(`activated_profile: ${r.name}`);
      console.log(`active_auth: ${r.activePath}`);
      console.log(`active_mode: ${r.mode}`);
      console.log("note: Restored saved credential bytes only; sign-in is unverified. Saved credentials may expire, be revoked, or be superseded by refresh elsewhere. Restart the affected seat and use the existing account verification; fresh sign-in may be required.");
      console.log(`note: ${r.note}`);
    });

  withRuntime(auth.command("sign-out"))
    .description("Remove one Codex login's matching active, saved and staged login files (auth.json, auth-profiles/*.json, auth-login/*/auth.json) from a Codex home.")
    .option("--profile <profile>", "Sign out the login saved in this profile (default: the active login)")
    .option("--codex-home <dir>", "The Codex home to act on (default: CODEX_HOME, else ~/.codex)")
    .option("--json", "Print the result as JSON (names and counts only)")
    .addHelpText("after", `
Removes the active auth.json, if it holds that login, and the saved profiles (auth-profiles/*.json) holding the same
login, whatever saved them: rig auth save, a provider switch's before-switch copy, or another application using that
profile store. A copy that rig auth login left in its own folder (auth-login/*/auth.json) goes too, so a later login
doesn't save it again. The same login means the same person in the same ChatGPT workspace, so a refreshed copy counts
and a colleague's login in a shared workspace stays. An API-key login matches only identical copies. Other logins and
other homes stay, and other locations in the home aren't scanned.

Files it can't check are kept and named: links, unreadable files, files that aren't a login, and logins it can't tell
apart from this one because a person or workspace is missing. If any are left, or a copy couldn't be removed, it reports
the sign-out as incomplete and exits 1. Run again, it reports that the profile (or active login) it was given is gone.

It doesn't revoke the login at OpenAI. Native Codex logout, this local cleanup and revocation at the provider are separate
operations. Codex sessions already running keep their login until restarted, and a login kept in the OS keyring isn't in
these files. A sign-in, refresh or switch running at the same moment isn't covered. To remove saved profiles after the
active auth.json has gone, name one that's still there with --profile.`)
    .action((opts: { runtime: string; profile?: string; codexHome?: string; json?: boolean }) => {
      if (!ensureRuntime(opts.runtime)) return;
      const r = authSignOut(paths(opts.codexHome), opts.profile);
      if (opts.json) {
        console.log(JSON.stringify(r));
        if (!r.ok || r.outcome === "incomplete") process.exitCode = 1;
        return;
      }
      if (!r.ok) return fail(r.reason);
      const which = opts.profile ? `the login saved in ${opts.profile}` : "the active login";
      console.log(r.target === "absent" ? `signed_out: nothing (${opts.profile ? `no profile named ${opts.profile}` : "no active login"} in this home)`
        : r.target === "unchecked" ? `incomplete: nothing removed (${which} could not be checked)`
        : r.outcome === "incomplete" ? `incomplete: ${which} (see ${[r.notRemoved.length ? "not_removed" : "", r.unchecked.length ? "unchecked" : ""].filter(Boolean).join(" and ")})`
        : `signed_out: ${which}`);
      console.log(`removed_active: ${r.removedActive ? "yes" : "no"}`);
      console.log(`removed_profiles: ${r.removedProfiles.length ? r.removedProfiles.join(", ") : "none"}`);
      if (r.removedStagedLogins) console.log(`removed_staged_logins: ${r.removedStagedLogins}`);
      if (r.notRemoved.length) console.log(`not_removed: ${r.notRemoved.join(", ")}`);
      if (r.savedProfiles !== undefined) console.log(`saved_profiles: ${r.savedProfiles} (not checked; name one with --profile to sign out the login it holds)`);
      else if (r.target !== "absent") console.log(`kept_profiles: ${r.keptProfiles}`);
      if (r.unchecked.length) console.log(`unchecked (kept; couldn't check whose login): ${r.unchecked.join(", ")}`);
      console.log(`note: ${r.note}`);
      if (r.outcome === "incomplete") process.exitCode = 1;
    });

  withRuntime(auth.command("validate <profile>"))
    .description("Check a profile's file mode + JSON parseability (NOT live-auth).")
    .action((profile: string, opts: { runtime: string }) => {
      if (!ensureRuntime(opts.runtime)) return;
      const r = authValidate(paths(), profile);
      if (!r.ok) return fail(r.reason);
      console.log(`profile_valid: ${r.name}`);
      console.log(`profile_path: ${r.path}`);
      console.log(`profile_mode: ${r.mode}`);
      console.log("note: checks file mode + JSON parseability only, NOT live account state.");
    });

  const seats = auth.command("seats").description("Seat -> profile registry (metadata only; not proof of a live account).");

  withRuntime(seats.command("list"))
    .description("List seat -> profile mappings.")
    .action((opts: { runtime: string }) => {
      if (!ensureRuntime(opts.runtime)) return;
      for (const row of authSeatsList(paths())) console.log(`${row.seat}\t${row.authProfile}\t${row.updatedTs}`);
      console.log(`# ${SEAT_REGISTRY_DISCLAIMER}`);
    });

  withRuntime(seats.command("show <seat>"))
    .description("Show the registry row for one seat.")
    .action((seat: string, opts: { runtime: string }) => {
      if (!ensureRuntime(opts.runtime)) return;
      const r = authSeatShow(paths(), seat);
      if (!r.ok) return fail(r.reason);
      console.log(`seat: ${r.row.seat}`);
      console.log(`rig: ${r.row.rig}`);
      console.log(`runtime: ${r.row.runtime}`);
      console.log(`cwd: ${r.row.cwd}`);
      console.log(`auth_profile: ${r.row.authProfile}`);
      console.log(`updated_ts: ${r.row.updatedTs}`);
      console.log(`note: ${SEAT_REGISTRY_DISCLAIMER}`);
    });

  withRuntime(seats.command("set"))
    .description("Upsert a seat -> profile metadata row.")
    .requiredOption("--seat <seat>", "Seat session name")
    .requiredOption("--rig <rig>", "Rig name")
    .option("--cwd <cwd>", "Working dir (metadata)")
    .option("--profile <profile>", "Auth profile label (or omit for unknown)")
    .action((opts: { runtime: string; seat?: string; rig?: string; cwd?: string; profile?: string }) => {
      if (!ensureRuntime(opts.runtime)) return;
      const r = authSeatSet(
        paths(),
        { seat: opts.seat ?? "", rig: opts.rig ?? "", runtime: "codex", cwd: opts.cwd, authProfile: opts.profile },
        depsOverride?.now,
      );
      if (!r.ok) return fail(r.reason);
      console.log(`seat_upserted: ${r.seat}`);
      console.log(`registry_path: ${r.registryPath}`);
      console.log(`registry_mode: ${r.mode}`);
      console.log(`note: ${r.disclaimer}`);
    });

  withRuntime(seats.command("report"))
    .description("Counts: total / known / unknown / malformed.")
    .action((opts: { runtime: string }) => {
      if (!ensureRuntime(opts.runtime)) return;
      const r = authSeatsReport(paths());
      console.log(`registry_present: ${r.registryPresent ? "yes" : "no"}`);
      console.log(`registry_mode: ${r.registryMode ?? "n/a"}`);
      console.log(`registry_mode_safe: ${r.registryModeSafe}`);
      console.log(`total_seats: ${r.total}`);
      console.log(`known_profiles: ${r.known}`);
      console.log(`unknown_profiles: ${r.unknown}`);
      console.log(`malformed_rows: ${r.malformed}`);
      console.log(`# ${SEAT_REGISTRY_DISCLAIMER}`);
    });

  return auth;
}
