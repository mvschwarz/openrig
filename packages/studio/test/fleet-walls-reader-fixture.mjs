export const AS_OF = '2026-11-16T22:00:00.000Z';
export function fixture() {
  const at = AS_OF, metrics = {cpu_count: 4, cpu_idle_ratio: 0.8, load1: 1,
    memory_total_bytes: 16 * 1024 ** 3, memory_used_bytes: 16 * 1024 ** 3,
    memory_available_bytes: null, memory_pressure_level: 1, swap_used_bytes: 1024 ** 3,
    disk_available_bytes: 30 * 1024 ** 3, disk_capacity_bytes: 100 * 1024 ** 3};
  const series = value => Array.from({length: 8}, (_, n) => ({at: new Date(Date.parse(at) - (7 - n) * 60000).toISOString(), value}));
  return {ledger: {schemaVersion: 1, updatedAt: at, owner: 'Example owner', policy: {freshnessMinutes: 15, attentionBelowPercent: 20, switchAtOrBelowPercent: 10},
      machines: [{id: 'host-a', label: 'Host A', usageClass: 'test', notes: ''}],
      accounts: [{id: 'pool-a', provider: 'claude', identity: 'example', plan: 'test', allocation: 'test', signInRoute: 'test', notes: ''}],
      bindings: [], readings: ['weekly', 'five_hour'].map((window, n) => ({id: 'reading-' + n, accountId: 'pool-a', machineId: 'host-a', window,
        observedAt: at, percentLeft: 50, resetAt: '2026-11-17T12:00:00.000Z', exhaustedAt: null, source: 'Invented ledger observation'})), signals: [], providerResets: []},
    nativeSummary: {schema: 'openrig.observability.v1', generated_at: at, hosts: [{host_id: 'host-a', scope: 'macos_guest', observed_at: at, state: 'fresh', metrics}]},
    history: {hosts: {'host-a': {cpuIdle: series(0.8), disk: series(metrics.disk_available_bytes), swapIn: series(100), swapOut: series(200)}}},
    rules: {joinMaxAgeSeconds: 120, cpu: {windowSeconds: 300, maxGapSeconds: 90, warningRatio: 0.9, criticalRatio: 0.98, loadPerCore: 1},
      linuxMemory: {warningRatio: 0.1, criticalRatio: 0.05},
      machines: {'host-a': {name: 'Host A', scope: 'ours', owner: 'Existing operator', disk: {job: 'example-job', volume: 'data', floorBytes: 10 * 1024 ** 3}}}, accountMachines: {'pool-a': ['host-a']}},
    placements: [{at, machine: 'host-a', natives: [{uuid: 'opaque-a', seat: 'agent@example', rig: 'example', account: 'pool-a', verified: true, runtimeLabel: 'Claude Code · Example model', activity: 'Idle'}]}],
    queue: [], queueKnown: true, queueTruncated: false, leases: {observedAt: at, complete: true, records: []}, sourceRecords: []};
}
