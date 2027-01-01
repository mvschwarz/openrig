// What the bridge needs from the phone hardware, kept small so other backends (an Android SMS gateway, Mac Messages) can
// be added beside the GL.iNet router one. Correlation (which ask a reply answers) stays in the daemon, so every backend
// gets the same rules; a backend only sends, lists what arrived, and optionally reports its own state.

/** One message the backend received. */
export interface InboundText {
  /** The backend's own id for the message, when it has one. */
  id: string | null;
  /** The sender's number as the backend reports it. Private: never logged or forwarded. */
  from: string;
  text: string;
  /** The backend's time for the message, as reported (used only in a derived event id). */
  time: string | null;
  /** The backend's storage index for the message, when it reports one (used only in a derived event id). */
  index: string | null;
  /** When the message was sent, as an ISO time, only when the backend's time is unambiguous. */
  sentAt: string | null;
}

/** A send the backend didn't confirm. `definite` is true when the backend certainly did NOT take the text (it refused,
 *  or the request never reached it); false when it may have (a timeout, a lost response). */
export class BackendSendError extends Error {
  constructor(message: string, readonly definite: boolean) {
    super(message);
    this.name = "BackendSendError";
  }
}

export interface TextBackend {
  /** Short name, also the prefix of the event ids the bridge derives from this backend's messages. */
  readonly kind: string;
  /** Resolves when the backend accepted the text for sending (custody, not arrival). Throws BackendSendError. */
  send(to: string, body: string): Promise<void>;
  /** The messages the backend received (inbound only), in any order. Throws when it can't read them. `note` takes a line
   *  for the bridge's log about a received message the backend couldn't read (it names fields, never their values). */
  listInbound(note?: (line: string) => void): Promise<InboundText[]>;
  /** Optional: the backend's own view of whether it can send (signal, SIM, session). Not every backend has one. */
  status?(): Promise<{ ok: boolean; detail: string }>;
}
