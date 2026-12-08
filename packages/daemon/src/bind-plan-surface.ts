// What `rig setup` reads to tell the person, before the daemon starts, which addresses its default bind listens on: the
// same bind plan and Tailscale detection the daemon applies at startup.
export { resolveBindPlan, type BindPlan } from "./domain/bind-plan.js";
// What `rig doctor` and `rig daemon status` read to say whether a bound listener is on a public address: the classifier the
// daemon logs with at bind.
export { classifyListenAddress, wildcardExposure, publicExposure, type ListenAddressClass } from "./domain/bind-plan.js";
export { detectTailscaleInterface } from "./middleware/auth-bearer-token.js";
// What `rig daemon start` records about the bearer checks of the daemon it starts: the derivation the daemon applies (#4181).
export { resolveBearerChecks, type BearerChecks } from "./middleware/auth-bearer-token.js";
