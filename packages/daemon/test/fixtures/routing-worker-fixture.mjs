// A stand-in routing worker for the process tests: it misbehaves in the way argv[2] names. Plain JS, so it starts fast
// with no loader; it reads no database and writes nothing.
const mode = process.argv[2];
process.once("message", (request) => {
  const report = { scope: request.rigId ? "rig" : "host", ...(request.rigId ? { rigId: request.rigId } : {}), findings: [], unavailable: [] };
  const send = (value, then) => process.send(value, () => then?.());
  switch (mode) {
    case "report": return send({ kind: "report", report }, () => process.disconnect());
    case "not-found": return send({ kind: "not-found" }, () => process.disconnect());
    case "report-then-hang": return send({ kind: "report", report }, () => setInterval(() => {}, 1_000));
    case "report-then-crash": return send({ kind: "report", report }, () => process.exit(3));
    case "exit-no-report": return process.exit(0);
    case "malformed": return send({ kind: "report", report: { scope: "rig", findings: "not a list" } }, () => process.disconnect());
    case "oversized": return send({ kind: "report", report: { ...report, unavailable: ["x".repeat(64 * 1024)] } }, () => process.disconnect());
    case "wrong-rig": return send({ kind: "report", report: { ...report, scope: "rig", rigId: "some-other-rig" } }, () => process.disconnect());
    case "twice": send({ kind: "report", report }); return send({ kind: "report", report }, () => process.disconnect());
    case "hang": return setInterval(() => {}, 1_000);
    // Broken IPC: the channel is dropped with no answer, then the child exits cleanly, or keeps running.
    case "disconnect-exit": process.disconnect(); return setTimeout(() => process.exit(0), 20);
    case "disconnect-hang": process.disconnect(); return setInterval(() => {}, 1_000);
    default: return process.exit(9);
  }
});
