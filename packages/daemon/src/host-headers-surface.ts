// A host's extra request headers (hosts.yaml headers_file), for the CLI: its cross-host calls read and send them the
// same way the daemon's do, and handle a redirect the same way.
export { headersFileOpenToOthers, readHostHeaders, redirectNotFollowed, redirectWithHeaders, type HostHeadersResult } from "./domain/hosts/host-headers.js";
