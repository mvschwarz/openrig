// People's identity rules the host still needs: Core's entity rule for a person's id (People's Add me), and whether a conversation's
// viewer has a link in humanPrincipals (the human check before a send).

/** Core's entity rule for a person's id (add-self.mjs uses it too). */
export const ENTITY = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;

/** Whether this viewer HAS a link in humanPrincipals (workspace-human's own rule: the key trimmed and lower-cased is
 *  the verified e-mail, or exactly "sub:" + the verified subject). The local page (no e-mail) counts as linked: it's checked as before. */
export function linkedViewer(principals, viewer) {
  const email = String(viewer?.email ?? "").trim().toLowerCase(), sub = typeof viewer?.sub === "string" && viewer.sub ? `sub:${viewer.sub}` : "";
  if (!email) return true;
  return Object.keys(principals ?? {}).some((k) => k.trim().toLowerCase() === email || (!!sub && k === sub));
}
