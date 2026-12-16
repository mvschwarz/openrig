// One identity for an agent request, shared by the daemon and its native hook.
const { createHash } = require("node:crypto");
function permissionRequestId(
  seat: { nodeId: string; generation: string },
  request: { nativeRef: string; requestId: string },
) {
  const key = JSON.stringify([seat.nodeId, seat.generation, request.nativeRef, request.requestId]);
  return `qitem-runner-permission-${createHash("sha256").update(key).digest("hex").slice(0, 24)}`;
}
module.exports = { permissionRequestId };
