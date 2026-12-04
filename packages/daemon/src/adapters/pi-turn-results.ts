export type TurnMarker = "stop" | "error" | "aborted" | "length" | "retry" | "process-error";

/** One terminal observation: the marker, and the ending assistant message's persisted entry id when the event
 *  stream named it. That entry id is the turn's real identity: Pi's own usage entry for the same message carries
 *  the same id, so a live report and a usage entry can be joined by it even though their timestamps differ. */
export type TurnResult = { readonly marker: TurnMarker; readonly entryId: string | null };

function assistantReason(message: unknown) {
  if (!message || typeof message !== "object" || !("role" in message) || message.role !== "assistant"
    || !("stopReason" in message)) return null;
  const reason = message.stopReason;
  return reason === "stop" || reason === "error" || reason === "aborted" || reason === "length" || reason === "toolUse"
    ? reason : null;
}

/** The persisted entry id an event names: the RPC's `entryId`, or the extension event's `messageEntryId`. */
function entryIdOf(event: Record<string, unknown>): string | null {
  if (typeof event.entryId === "string" && event.entryId) return event.entryId;
  if (typeof event.messageEntryId === "string" && event.messageEntryId) return event.messageEntryId;
  return null;
}

export class PiTurnResults {
  private reason: ReturnType<typeof assistantReason> = null;
  private retrying = false;
  private reportedFailure = false;
  private entryId: string | null = null;

  private result(marker: TurnMarker): TurnResult {
    return { marker, entryId: this.entryId };
  }

  observe(event: Record<string, unknown>): TurnResult | null {
    switch (event.type) {
      case "agent_start":
      case "turn_start":
        this.reason = null;
        this.reportedFailure = false;
        this.entryId = null;
        break;
      case "turn_end":
      case "message_end": {
        const reason = assistantReason(event.message);
        if (reason) this.reason = reason;
        // Only an assistant message's entry is this turn's identity; a tool result's id is a different entry.
        if (event.message && typeof event.message === "object" && (event.message as { role?: unknown }).role === "assistant") {
          this.entryId = entryIdOf(event) ?? this.entryId;
        }
        break;
      }
      case "auto_retry_start":
        if (this.retrying && (this.retryAttempt === undefined || event.attempt === this.retryAttempt)) {
          this.retryAttempt = event.attempt;
          return null;
        }
        this.retrying = true;
        this.retryAttempt = event.attempt;
        this.reportedFailure = false;
        return this.result("retry");
      case "auto_retry_end":
        this.retrying = false;
        if (event.success === false && !this.reportedFailure) {
          this.reason = null;
          this.reportedFailure = true;
          return this.result("error");
        }
        break;
      case "agent_end": {
        const messages: readonly unknown[] = Array.isArray(event.messages) ? event.messages : [];
        const reason = [...messages].reverse().map(assistantReason).find(value => value !== null) ?? this.reason;
        this.reason = null;
        if (event.willRetry === true || event.isTerminal === false || event.willContinue === true) {
          if (reason !== "error" || this.retrying) return null;
          this.retrying = true;
          this.retryAttempt = undefined;
          return this.result("retry");
        }
        if (reason === "error" && (this.reportedFailure || (this.retrying && event.willRetry !== false && event.isTerminal !== true))) return null;
        if (reason && reason !== "toolUse") {
          this.retrying = false;
          this.reportedFailure = reason === "error";
          return this.result(reason);
        }
        break;
      }
    }
    return null;
  }

  private retryAttempt: unknown;

  exited(code: number | null): TurnResult | null {
    // A process exit has no ending assistant entry to name, so it carries no turn identity.
    if (code !== null && code !== 0) return { marker: "process-error", entryId: null };
    return this.retrying ? { marker: "aborted", entryId: this.entryId } : null;
  }
}
