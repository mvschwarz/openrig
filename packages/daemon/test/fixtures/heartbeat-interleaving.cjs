const fs = require('node:fs');
const path = require('node:path');
const { isMainThread, workerData } = require('node:worker_threads');
const dir = process.env.HEARTBEAT_INTERLEAVING_DIR;
if (dir) {
  const Database = require('better-sqlite3');
  const probe = new Database(':memory:');
  const proto = Object.getPrototypeOf(probe.prepare('SELECT 1'));
  probe.close();
  const get = proto.get;
  const run = proto.run;
  const requested = path.join(dir, 'requested');
  const result = path.join(dir, 'heartbeat-result');
  const sleep = new Int32Array(new SharedArrayBuffer(4));
  proto.get = function (...args) {
    const value = get.apply(this, args);
    if (!isMainThread || !this.database.inTransaction || !fs.existsSync(path.join(dir, 'armed'))) return value;
    const mode = fs.readFileSync(path.join(dir, 'armed'), 'utf8');
    const previousLimit = Error.stackTraceLimit;
    Error.stackTraceLimit = 30;
    const frames = new Error().stack || '';
    Error.stackTraceLimit = previousLimit;
    // Each mode pauses the daemon at the first read of one read-then-write transaction, so the heartbeat's write lands between
    // that read and the transaction's first write.
    const target = mode === 'create'
      ? this.source.includes('SELECT rig_id FROM pods WHERE id') && frames.includes('RigRepository.addNode')
      : mode === 'cleanup'
        ? frames.includes('RigTeardownOrchestrator.atomicNodeCleanup')
        // A launched seat's registration: the session, its status, its binding and the launch event (node-launcher).
        : mode === 'launch'
          ? frames.includes('SessionRegistry.registerSession') && frames.includes('NodeLauncher.')
          // A terminal member's node at rig up.
          : mode === 'terminal'
            ? this.source.includes('SELECT rig_id FROM pods WHERE id') && frames.includes('processTerminalMember')
            // rig down's stop request, recorded on every launched session before the kills (not with --force).
            : mode === 'stop'
              ? frames.includes('SessionRegistry.getBindingForNode') && frames.includes('RigTeardownOrchestrator.') && !frames.includes('atomicNodeCleanup')
              : false;
    if (!target || fs.existsSync(requested)) return value;
    fs.writeFileSync(requested, mode);
    const deadline = Date.now() + 15000;
    while (!fs.existsSync(result) && Date.now() < deadline) Atomics.wait(sleep, 0, 0, 10);
    if (!fs.existsSync(result)) throw new Error('heartbeat did not reach the controlled interleaving');
    return value;
  };
  proto.run = function (...args) {
    if (isMainThread || !workerData?.sql || this.source !== workerData.sql || !fs.existsSync(requested) || fs.existsSync(result)) {
      return run.apply(this, args);
    }
    try {
      const value = run.apply(this, args);
      fs.writeFileSync(result, 'committed');
      return value;
    } catch (error) {
      fs.writeFileSync(result, error.code || 'error');
      throw error;
    }
  };
}
