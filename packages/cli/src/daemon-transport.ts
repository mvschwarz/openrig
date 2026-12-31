import { HttpsProxyAgent, type HttpsProxyAgentOptions } from "https-proxy-agent";
import type { ClientRequest } from "node:http";
import { TLSSocket } from "node:tls";
import { nodeHttpFetch } from "./long-request-fetch.js";
import { assertSelectedEndpoint } from "./selected-endpoint.js";

/** A failed proxy connection is not evidence that the daemon answered or stopped. */
export class SandboxProxyError extends Error {
  readonly code = "ESANDBOXPROXY";
  constructor(message: string) {
    super(message);
    this.name = "SandboxProxyError";
  }
}

/**
 * Waits for the daemon's TLS handshake through the tunnel to finish. https-proxy-agent returns this socket mid-handshake,
 * and Node 22.24.0 (nodejs/node#67606; later lines carry the same check) fails a request with "socket hang up" when the
 * socket it's handed already holds unread bytes: on a busy machine, the daemon's handshake reply. On 'secureConnect' that
 * reply has been read, and a Node/OpenSSL daemon sends its session tickets only after the client's last handshake message.
 * Limit: a TLS endpoint that sends its NewSessionTicket in a separate record (a Go server, say, or a TLS-terminating proxy
 * in front of the daemon) can still trip Node's check after 'secureConnect'. The complete fix is upstream (nodejs/node#68144).
 */
function handshakeFinished(socket: TLSSocket, daemon: string, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const stopListening = () => {
      socket.off("secureConnect", onSecure).off("error", fail).off("close", onClose);
      signal?.removeEventListener("abort", onAbort);
    };
    const onSecure = () => {
      stopListening();
      resolve();
    };
    const fail = (error: unknown) => {
      stopListening();
      // This socket never reaches the request, so nothing else listens to it: keep a late error from its tunnel (the tunnel
      // socket's own abort reaches it as an 'error') from going unhandled.
      socket.on("error", () => {});
      socket.destroy();
      reject(error);
    };
    const onClose = () => fail(signal?.aborted ? signal.reason
      : new Error(`The TLS connection to daemon ${daemon} through the sandbox proxy closed before its handshake finished.`));
    const onAbort = () => fail(signal?.reason);
    if (signal?.aborted) {
      onAbort();
      return;
    }
    socket.once("secureConnect", onSecure).once("error", fail).once("close", onClose);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

class SandboxProxyAgent<Uri extends string> extends HttpsProxyAgent<Uri> {
  constructor(proxy: URL, options: HttpsProxyAgentOptions<Uri>, private readonly daemon: string,
    private readonly callerSignal: AbortSignal | undefined) {
    super(proxy, options);
  }

  override async connect(req: ClientRequest, options: Parameters<HttpsProxyAgent<string>["connect"]>[1]) {
    let status: number | undefined;
    const onConnect = (response: { statusCode: number }) => { status = response.statusCode; };
    req.once("proxyConnect", onConnect);
    let socket: Awaited<ReturnType<HttpsProxyAgent<string>["connect"]>>;
    try {
      socket = await super.connect(req, options);
      if (status !== undefined && status !== 200) {
        // The library has closed the real proxy socket and returned a replay socket. Discard that response before
        // node:http can mistake it for a daemon reply; let the agent reject the request through its normal callback.
        socket.destroy();
        throw new SandboxProxyError(`Sandbox proxy refused CONNECT (HTTP ${status}) for daemon ${this.daemon}; no daemon request was sent.`);
      }
    } catch (error) {
      if (error instanceof SandboxProxyError || this.callerSignal?.aborted) throw error;
      // Do not retain ECONNREFUSED as the daemon's cause, or expose a proxy URL/parser message with credentials.
      throw new SandboxProxyError(`Sandbox proxy could not establish CONNECT for daemon ${this.daemon}.`);
    } finally {
      req.removeListener("proxyConnect", onConnect);
    }
    // CONNECT succeeded, so a TLS error from here on is the daemon's own (a certificate that fails verification, say): the
    // wait sits outside the catch above. secureConnecting is Node's undocumented flag, set on every TLSSocket and cleared
    // just before 'secureConnect'. The documented getProtocol() can't stand in: on a client mid-handshake it already reads
    // "TLSv1.3", not "unknown". The flag is false for an HTTPS proxy's own connection returned for an HTTP daemon, which
    // must not wait, and if a later Node drops it the socket is handed over at once, as before.
    if (socket instanceof TLSSocket && (socket as TLSSocket & { secureConnecting?: boolean }).secureConnecting === true) {
      await handshakeFinished(socket, this.daemon, this.callerSignal);
    }
    return socket;
  }
}

/** Only the configured daemon origin opts into the sandbox's supplied proxy. The sandbox runtime sets
 * SANDBOX_RUNTIME=1 alongside HTTP(S)_PROXY and a loopback NO_PROXY that would otherwise select an unreachable
 * direct socket. The proxy still decides whether the daemon host/port is allowed; never retry outside it. */
export function daemonFetch(baseUrl: string, direct: typeof fetch = fetch): typeof fetch {
  // #5755: a selected home's command builds no transport to another daemon (selected-endpoint.ts).
  assertSelectedEndpoint(baseUrl);
  return async (input, init) => {
    if (process.env.SANDBOX_RUNTIME !== "1") return direct(input, init);
    let target: URL, url: URL;
    try {
      target = new URL(baseUrl);
      url = new URL(input instanceof Request ? input.url : String(input));
    } catch {
      // Keep invalid explicit targets with their existing transport; construction and MCP startup must not throw.
      return direct(input, init);
    }
    if (url.origin !== target.origin || (url.protocol !== "http:" && url.protocol !== "https:")) return direct(input, init);
    const value = url.protocol === "https:"
      ? process.env.https_proxy || process.env.HTTPS_PROXY
      : process.env.http_proxy || process.env.HTTP_PROXY;
    if (!value) return direct(input, init);
    let proxy: URL;
    try {
      proxy = new URL(value);
      if (proxy.protocol !== "http:" && proxy.protocol !== "https:") throw new TypeError();
    } catch {
      // Proxy URLs can contain credentials. Do not include the value or URL parser error in diagnostics.
      console.warn("The sandbox daemon proxy URL is invalid; keeping the caller's transport.");
      return direct(input, init);
    }
    init?.signal?.throwIfAborted();
    // One agent per call: the caller's signal also cancels the proxy socket while CONNECT is pending.
    // This explicit CONNECT adapter works at Node 22's floor, without changing global agents or proxy variables.
    const daemon = `${url.hostname}:${url.port || (url.protocol === "https:" ? "443" : "80")}`;
    // keepAlive keeps the daemon from closing the tunnel after its response: a sandbox proxy can relay only the first
    // 8 KiB of a tunnel its upstream closed (#4969). nodeHttpFetch destroys this agent, and its socket, once the request closes.
    const options = { keepAlive: true, signal: init?.signal ?? undefined };
    const agent = proxy.protocol === "https:"
      ? new SandboxProxyAgent<"https:">(proxy, options, daemon, options.signal)
      : new SandboxProxyAgent<"http:">(proxy, options, daemon, options.signal);
    return nodeHttpFetch(input, init, agent);
  };
}
