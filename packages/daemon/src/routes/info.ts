import { Hono } from "hono";
import { getOpenRigInstallRoot } from "../domain/cwd-resolution.js";
import { thisMachineName } from "../domain/hosts/machine-name.js";
import type { RigRepository } from "../domain/rig-repository.js";
import type { SettingsStore } from "../domain/user-settings/settings-store.js";

// GET /api/info — daemon-info surface for tactical CLI awareness paths
// (OPR.0.3.2.22 Bug 3 first consumer: CLI default-cwd extension for
// path-form `rig up <install-internal-spec>` without --cwd).
//
// installRoot is the daemon's on-disk install root (the parent of the
// daemon's package directory). The CLI uses it to detect when a spec
// path lives inside the OpenRig install — the case that hits
// getOpenRigInstallCwdError at preflight without a --cwd override.
//
// name is the name a person can tell this machine by (machine-name.ts), or
// null. A paired machine's daemon reads it here to label this machine.
export function infoRoutes(opts: { hostname?: () => string } = {}): Hono {
  const app = new Hono();

  app.get("/", (c) => {
    const settings = c.get("settingsStore" as never) as SettingsStore | undefined;
    const rigs = c.get("rigRepo" as never) as RigRepository | undefined;
    return c.json({
      installRoot: getOpenRigInstallRoot(),
      name: thisMachineName({
        setting: () => settings?.resolveOne("host.name"),
        rigNames: () => rigs?.listUnarchivedRigNames() ?? [],
        hostname: opts.hostname,
      }),
    });
  });

  return app;
}
