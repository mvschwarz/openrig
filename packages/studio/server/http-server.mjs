// Every HTTP server Studio listens with. Node's default maxHeadersCount (2000 header lines) makes some Node versions drop the
// headers past it without a word (22.16 delivers about 1,023 pairs) and others refuse the request (431). A header a proxy adds
// last, like Tailscale's Funnel marker, would then go missing on a request padded with filler headers. So the count is
// unlimited, and the request's header size is bounded explicitly instead: Node's own 16 KiB, which a runtime flag can't raise
// here. A request over it still gets Node's 431.
import http from "node:http";

export const MAX_HEADER_BYTES = 16 * 1024;

/** @param {http.RequestListener} [listener] */
export function studioServer(listener) {
  const server = http.createServer({ maxHeaderSize: MAX_HEADER_BYTES }, listener);
  server.maxHeadersCount = 0;
  return server;
}
