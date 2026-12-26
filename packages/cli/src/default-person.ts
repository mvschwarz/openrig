/** The person this machine's OpenRig names as its default (`<id>@external`), or why there isn't one: the gateway's default
 *  person, else the only registered person (the daemon's resolveDefaultPerson). Read from this machine's OpenRig home. */
export async function defaultPersonAddress(): Promise<{ address: string } | { reason: string }> {
  try {
    const registry = await import("@openrig/daemon/gateway-human-registry");
    const people = registry.projectHumans();
    if (!people.ok) return { reason: people.error };
    const chosen = registry.resolveDefaultPerson(people.entities);
    return chosen.person ? { address: chosen.person.address } : { reason: chosen.source === "none" ? chosen.reason : "no default person" };
  } catch (error) {
    return { reason: (error as Error).message };
  }
}
