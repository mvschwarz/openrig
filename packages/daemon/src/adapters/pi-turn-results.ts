export type TurnMarker = "stop" | "error" | "aborted" | "length" | "retry" | "process-error";

function assistantReason(message: unknown) {
  if (!message || typeof message !== "object" || !("role" in message) || message.role !== "assistant"
    || !("stopReason" in message)) return null;
  const reason = message.stopReason;
  return reason === "stop" || reason === "error" || reason === "aborted" || reason === "length" || reason === "toolUse"
    ? reason : null;
}

export class PiTurnResults {
  private reason: ReturnType<typeof assistantReason> = null;
  private retrying = false;
  private reportedFailure = false;

  observe(event: Record<string, unknown>): TurnMarker | null {
    switch (event.type) {
      case "agent_start":
      case "turn_start":
        this.reason = null;
        this.reportedFailure = false;
        break;
      case "turn_end":
      case "message_end":
        this.reason = assistantReason(event.message) ?? this.reason;
        break;
      case "auto_retry_start":
        if (this.retrying && (this.retryAttempt === undefined || event.attempt === this.retryAttempt)) {
          this.retryAttempt = event.attempt;
          return null;
        }
        this.retrying = true;
        this.retryAttempt = event.attempt;
        this.reportedFailure = false;
        return "retry";
      case "auto_retry_end":
        this.retrying = false;
        if (event.success === false && !this.reportedFailure) {
          this.reason = null;
          this.reportedFailure = true;
          return "error";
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
          return "retry";
        }
        if (reason === "error" && (this.reportedFailure || (this.retrying && event.willRetry !== false && event.isTerminal !== true))) return null;
        if (reason && reason !== "toolUse") {
          this.retrying = false;
          this.reportedFailure = reason === "error";
          return reason;
        }
        break;
      }
    }
    return null;
  }

  private retryAttempt: unknown;

  exited(code: number | null): TurnMarker | null {
    if (code !== null && code !== 0) return "process-error";
    return this.retrying ? "aborted" : null;
  }
}
