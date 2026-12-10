export type TurnMarker = "stop" | "error" | "aborted" | "length" | "retry" | "process-error";

/** One terminal observation: the marker, and the ending assistant message's own `timestamp` — the exact
 *  message field that names the SAVED entry the same message persisted as. Pi's RPC events carry no entry id
 *  (verified against Pi 0.87.1: neither message_end nor turn_end has one, and message_end is forwarded before
 *  the message is saved), so the runner resolves the id from the saved entries after the turn, by matching
 *  this timestamp to the entry's `message.timestamp`. */
export type TurnResult = { readonly marker: TurnMarker; readonly endingTimestamp: string | number | null };

function assistantReason(message: unknown) {
  if (!message || typeof message !== "object" || !("role" in message) || message.role !== "assistant"
    || !("stopReason" in message)) return null;
  const reason = message.stopReason;
  return reason === "stop" || reason === "error" || reason === "aborted" || reason === "length" || reason === "toolUse"
    ? reason : null;
}

/** The ending assistant message's own `timestamp`, in whatever scalar shape the runtime gives it. The saved
 *  entry for the same message carries the identical field, compared with strict equality — a nearby time is
 *  never evidence of a match. Non-assistant messages never name the turn's identity. */
function assistantTimestamp(message: unknown): string | number | null {
  if (!message || typeof message !== "object" || (message as { role?: unknown }).role !== "assistant") return null;
  const { timestamp } = message as { timestamp?: unknown };
  return typeof timestamp === "string" || typeof timestamp === "number" ? timestamp : null;
}

export class PiTurnResults {
  private reason: ReturnType<typeof assistantReason> = null;
  private retrying = false;
  private reportedFailure = false;
  private endingTimestamp: string | number | null = null;

  private result(marker: TurnMarker): TurnResult {
    return { marker, endingTimestamp: this.endingTimestamp };
  }

  observe(event: Record<string, unknown>): TurnResult | null {
    switch (event.type) {
      case "agent_start":
      case "turn_start":
        this.reason = null;
        this.reportedFailure = false;
        this.endingTimestamp = null;
        break;
      case "turn_end":
      case "message_end": {
        const reason = assistantReason(event.message);
        if (reason) this.reason = reason;
        const timestamp = assistantTimestamp(event.message);
        if (timestamp !== null) this.endingTimestamp = timestamp;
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
        const ending = [...messages].reverse().find(message => message !== null && typeof message === "object"
          && (message as { role?: unknown }).role === "assistant");
        const endingAt = ending === undefined ? null : assistantTimestamp(ending);
        if (endingAt !== null) this.endingTimestamp = endingAt;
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
    // A process exit persisted no ending assistant message, so it names no saved entry either.
    if (code !== null && code !== 0) return { marker: "process-error", endingTimestamp: null };
    return this.retrying ? this.result("aborted") : null;
  }
}
