/** Admission failures share one boundary: callers can refuse any reserved or occupied address. */
export class SessionAddressConflict extends Error {
  readonly code: "address_conflict" | "rename_committed_moves_pending" = "address_conflict";
  constructor(address: string, message?: string) {
    super(message ?? `Team address '${address}' conflicts with another member. Choose another member name.`);
  }
}
