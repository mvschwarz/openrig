// Native psmux has one server per session. A rename preserves the server,
// processes and launch environment. A cross-server swap-pane is unsupported.
export interface NativeSwitch {
  node: string;
  canonical: string;
  staging: string;
  oldGeneration: string;
  nextGeneration: string;
  oldPane: string;
  nextPane: string;
}

interface Transport {
  check(temporary: string): void;
  exists(name: string): Promise<boolean>;
  env(name: string, key: string): Promise<string | undefined>;
  run(argv: string[]): Promise<string>;
  address(name: string, pane: string): string;
}

const fields = ["session_name", "session_id", "pid", "start_time", "pane_id", "pane_pid",
  "session_attached", "session_windows", "window_panes"];
const format = fields.map(f => "#{" + f + "}").join("|");
const states = ["ON-", "-NO", "N-O", "NO-"]; // old, new, absent: canonical / staging / parking
const moves = [[0, 2], [1, 0], [2, 1]] as const;

/** Every prefix has an inverse. Re-read both generations after every rename,
 * including a lost reply. No removal is safe until the final state is proved. */
export async function arrangeSessions(pair: NativeSwitch, direction: "commit" | "rollback" | "finish", io: Transport) {
  const { canonical, staging, node, oldGeneration, nextGeneration } = pair;
  if (!/^[a-zA-Z0-9_-]+@[a-zA-Z0-9_-]+$/.test(canonical) || !/^openrig-switch-[a-z0-9]{26}$/.test(staging)
      || !oldGeneration || !nextGeneration || oldGeneration === nextGeneration)
    throw new Error("Unrecognized native switch names or generations.");
  const parking = staging + "-hold";
  const names = [canonical, staging, parking];
  const seen = new Map<string, string>();
  async function read(name: string) {
    if (!await io.exists(name)) return null;
    const [line, owner, generation] = await Promise.all([
      io.run(["-t", "=" + name, "display-message", "-p", format]),
      io.env(name, "OPENRIG_NODE_ID"), io.env(name, "OPENRIG_OCCUPANT_GENERATION"),
    ]);
    const values = line.trim().split("|");
    if (values[0] !== name || owner !== node || !/^\$\d+$/.test(values[1] ?? "")
        || !/^%\d+$/.test(values[4] ?? "") || ![2, 3, 5].every(i => /^[1-9]\d*$/.test(values[i] ?? ""))
        || values.slice(6).join("|") !== "0|1|1")
      throw new Error("Expected the exact detached single-pane session " + name);
    const role = generation === oldGeneration ? "O" : generation === nextGeneration ? "N" : null;
    const pane = values[4]!;
    if (!role || (role === "O" ? io.address(canonical, pane) !== pair.oldPane : io.address(staging, pane) !== pair.nextPane))
      throw new Error("Unexpected native pane or generation for " + name);
    const identity = values.slice(1).join("|");
    if (seen.has(role) && seen.get(role) !== identity) throw new Error("The server or pane changed during exchange.");
    seen.set(role, identity);
    return { role, pane, values };
  }
  const want = direction === "rollback" ? 0 : 3;
  let expected = direction === "commit" ? 0 : undefined;
  for (let step = 0; step <= moves.length; ++step) {
    io.check(parking);
    const slots = await Promise.all(names.map(read));
    const state = slots.map(s => s?.role ?? "-").join("");
    const index = states.indexOf(state);
    if (expected !== undefined && expected !== index) throw new Error("Unexpected runtime switch state " + state);
    if (index === want || (direction !== "commit" && state === states[want]![0] + "--")) {
      return { current: io.address(canonical, slots[0]!.pane),
        retiring: slots[1] ? io.address(staging, slots[1].pane) : null };
    }
    // The staged process can exit between the two renames. If the exact
    // predecessor is the only survivor, put it back under its own name.
    const loneOld = direction === "rollback" && state === "--O";
    if ((!loneOld && index < 0) || direction === "finish") throw new Error("Cannot reconcile native sessions in state " + state);
    const forward = !loneOld && index < want;
    const [a, b] = moves[loneOld ? 0 : forward ? index : index - 1]!;
    const [from, to] = forward ? [a, b] : [b, a];
    const values = slots[from]!.values;
    const condition = fields.map((f, i) => "#{==:#{" + f + "}," + values[i] + "}")
      .reduceRight((right, left) => "#{&&:" + left + "," + right + "}");
    io.check(parking);
    const result = await io.run(["-t", "=" + names[from], "if-shell", "-F", condition,
      "rename-session " + names[to], "display-message -p switch-refused"]);
    if (result.includes("switch-refused")) throw new Error("The native session changed before rename.");
    expected = loneOld ? undefined : index + (forward ? 1 : -1);
  }
  throw new Error("Incomplete native session exchange.");
}
