# OpenRig Studio UI

This package is OpenRig's Studio UI: one app with six places (Home, Agents, Needs you, Work, Files, Apps), served by a small host beside the OpenRig daemon.

## Boundary

- **The base needs only the local OpenRig daemon.** Agents, conversations, terminals, the queue and files all come from the
  person's own daemon and the Studio providers. Nothing in the base needs a hosted account.
- **Optional modules stay separate.** Anything that depends on hosted services lives in its own module, apart from the base, so
  the base always stands alone.
- **The host runs beside OpenRig.** It uses the existing providers from `mvschwarz/openrig-studio-apps`
  (`@openrig/studio-host` and `@openrig/studio-collab`) without copying them here. Registered SDK apps run in a separately
  configured loopback SDK runtime; the host preserves that runtime’s access checks.
