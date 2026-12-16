// OPR.0.4.1.30 — static packaging gate (static-gate-mirrors-runtime doctrine).
//
// The published @openrig/cli VENDORS the built daemon: packages/cli `files` includes `daemon`, and
// scripts/build-package.sh copies packages/daemon/dist into packages/cli/daemon. cli does NOT depend
// on @openrig/daemon and cli/src imports no hono — so the vendored daemon resolves its runtime deps
// from the GLOBAL install's node_modules. Therefore the published cli MUST declare every runtime
// dependency the daemon declares; anything the daemon needs but cli omits will be missing on a fresh
// `npm install -g @openrig/cli` (it only "works" in-repo via monorepo hoisting).
//
// 0.4.0 shipped with @hono/node-ws declared by the daemon (it statically imports createNodeWebSocket
// at packages/daemon/src/server.ts) but NOT by the cli — so a fresh global install could not start
// the daemon (the worst-audience first-run break). This gate makes that whole class un-shippable.
//
// OpenRig's own workspace packages (@openrig/<name>) are the exception, as in scripts/smoke-fresh-install.sh: they
// aren't published, so build-package.sh ships each one inside the cli as <name>/dist and rewrites the daemon's imports
// to that copy. The cli lists each one in `files` and doesn't declare it, since a declared dependency on an
// unpublished package would send the install to the registry for it.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

function manifest(pkgRelToTest: string): { dependencies?: Record<string, string>; files?: string[] } {
  return JSON.parse(readFileSync(path.resolve(__dirname, pkgRelToTest), "utf8"));
}

function runtimeDeps(pkgRelToTest: string): Record<string, string> {
  return manifest(pkgRelToTest).dependencies ?? {};
}

const isOpenRigPackage = (dep: string) => dep.startsWith("@openrig/");

describe("packaging: cli mirrors the vendored daemon's runtime deps (OPR.0.4.1.30)", () => {
  const daemonDeps = runtimeDeps("../../daemon/package.json");
  const cliDeps = runtimeDeps("../package.json");

  it("declares EVERY third-party runtime dependency the vendored daemon requires", () => {
    // cli vendors the daemon, so cli.dependencies must be a superset of the daemon's third-party dependencies.
    const missing = Object.keys(daemonDeps).filter((dep) => !isOpenRigPackage(dep) && !(dep in cliDeps));
    expect(missing).toEqual([]);
  });

  it("ships each OpenRig package the vendored daemon requires inside the cli, without declaring it", () => {
    const own = Object.keys(daemonDeps).filter(isOpenRigPackage);
    const files = manifest("../package.json").files ?? [];
    expect(own.filter((dep) => !files.includes(dep.slice("@openrig/".length)))).toEqual([]);
    expect(own.filter((dep) => dep in cliDeps)).toEqual([]);
  });

  it("declares @hono/node-ws at the daemon's range (the 0.4.0 fresh-install break)", () => {
    // The exact regression: node-ws present in daemon, absent in cli.
    expect(cliDeps["@hono/node-ws"]).toBeDefined();
    expect(cliDeps["@hono/node-ws"]).toBe(daemonDeps["@hono/node-ws"]);
  });

  it("keeps mirrored shared deps at matching ranges (no drift between cli + daemon)", () => {
    // For every dep both declare, the ranges must match so the global install can't resolve a
    // different version than the daemon was built/tested against.
    const drifted = Object.keys(daemonDeps)
      .filter((dep) => dep in cliDeps && cliDeps[dep] !== daemonDeps[dep])
      .map((dep) => `${dep}: cli ${cliDeps[dep]} vs daemon ${daemonDeps[dep]}`);
    expect(drifted).toEqual([]);
  });
});
