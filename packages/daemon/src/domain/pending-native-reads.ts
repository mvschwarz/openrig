/** Share only overlapping reads of the same ordered, bounded PID batch.
 * The entry disappears before a completed read reaches its callers, so a later
 * identity proof always starts a new OS read. Callers must copy mutable results. */
export class PendingNativeReads<T> {
  private readonly pending = new Map<string, Promise<T>>();

  read(pids: readonly number[], load: () => Promise<T>): Promise<T> {
    const key = pids.join(",");
    const current = this.pending.get(key);
    if (current) return current;
    const read = load().finally(() => {
      if (this.pending.get(key) === read) this.pending.delete(key);
    });
    this.pending.set(key, read);
    return read;
  }
}
