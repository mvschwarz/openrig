// A Studio with other machines paired: where this Studio can't do something for an agent on another machine yet, the page says so and
// prints the exact step there: the machine's shell connection when its operator noted one ('ssh <host>' in Core's host entry notes), then the
// seat's own attach command as its Core gives it (rig ps; it names that daemon's tmux server). Nothing is guessed when either is missing.
import test from "node:test";
import assert from "node:assert/strict";
import { agentOf, sshOf, pageOf } from "../server/places/machines.mjs";
import { stepThere, commandThere, MWORDS } from "../web/places/agents/machines.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

test("a host entry's notes may carry the operator's own shell connection command, options included, shown as it is written", () => {
  const notes = "Operator-owned origin; name Station B; ssh station-b-host; page https://station-b.example";
  assert.equal(sshOf(notes), "ssh station-b-host");
  assert.equal(pageOf(notes), "https://station-b.example", "the page note still reads");
  assert.equal(sshOf("name BOX-02; ssh -p 2222 -i ~/.ssh/id_box ubuntu@box-02"), "ssh -p 2222 -i ~/.ssh/id_box ubuntu@box-02", "user and port options kept");
  assert.equal(sshOf("ssh station-b-host  "), "ssh station-b-host", "trailing space trimmed");
  // An operator's real command (243-287 characters with its -o options) prints whole; one past 600 isn't cut, it's none.
  const long = `ssh -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=~/.ssh/known_hosts_box -o IdentitiesOnly=yes -i ~/.ssh/id_box_ed25519 -o ProxyCommand=none -o ConnectTimeout=20 ubuntu@box-02.example.test`;
  assert.ok(long.length > 240 && long.length < 600, String(long.length));
  assert.equal(sshOf(`Operator-owned paired machine; primary-vantage read; native transport; name BOX-02; ${long}`), long);
  assert.equal(sshOf(`name x; ssh ${"a".repeat(700)}`), null, "too long to show whole: none, never a cut command");
  for (const none of ["name x", "page https://x.example", "sshd on", "", null]) assert.equal(sshOf(none), null, String(none));
  assert.equal(sshOf("ssh a\u0007b"), null, "no control characters");
});

test("a paired seat carries its own attach command from its Core's node row", () => {
  const n = { canonicalSessionName: "lead@kernel", logicalId: "dev.lead", runtime: "claude-code", podNamespace: "dev", tmuxAttachCommand: "tmux -L openrig attach -t lead@kernel" };
  assert.equal(agentOf(n, "m1").attach, "tmux -L openrig attach -t lead@kernel");
  assert.equal(agentOf({ ...n, tmuxAttachCommand: null }, "m1").attach ?? null, null, "none when Core gives none");
});

// A long command shows whole, copy-ready, with one Copy button, never as a wall of text.
test("the step: one copy-ready command (the noted connection running Core's own attach), one Copy button; without a command, it says so", () => {
  const a = { name: "lead", seat: "lead@kernel", attach: "tmux -L openrig attach -t lead@kernel" };
  assert.equal(commandThere(a, { ssh: "ssh station-b-host" }), "ssh station-b-host -t 'tmux -L openrig attach -t lead@kernel'", "one line: connect and attach");
  assert.equal(commandThere(a, {}), "tmux -L openrig attach -t lead@kernel", "no connection noted: run it on the machine");
  assert.equal(commandThere({ attach: "tmux attach -t 'x y'" }, { ssh: "ssh h" }), "ssh h -t 'tmux attach -t '\\''x y'\\'''", "a quote inside survives the shell");
  const withSsh = toHtml(stepThere(a, { ssh: "ssh station-b-host" }, "Station B"));
  assert.match(withSsh, /<p>To use it now, run this in a terminal on your computer:<\/p><div class="v2a-cmd"><code class="mono" data-attach>ssh station-b-host -t 'tmux -L openrig attach -t lead@kernel'<\/code><button class="or-btn small" type="button" data-copy="ssh station-b-host -t 'tmux -L openrig attach -t lead@kernel'">Copy command<\/button>/);
  const noSsh = toHtml(stepThere(a, {}, "Station B"));
  assert.match(noSsh, /<p>To use it now, run this in a terminal on Station B:<\/p><div class="v2a-cmd"><code class="mono" data-attach>tmux -L openrig attach -t lead@kernel<\/code><button[^>]*data-copy="tmux -L openrig attach -t lead@kernel">Copy command/);
  assert.equal(toHtml(stepThere({ name: "lead", seat: "lead@kernel" }, { ssh: "ssh station-b-host" }, "Station B")), `<p>${MWORDS.noAttach("lead", "Station B")}</p>`,
    "no command from Core: never a made-up one");
  assert.equal(MWORDS.noAttach("lead", "Station B"), "The command to attach to lead on Station B isn't available here.", "unavailable, never 'no session'");
  assert.equal(MWORDS.convGap("lead", "Station B"), "lead's current conversation doesn't show in this Studio yet: it runs on Station B.", "current: earlier sessions read below it");
  assert.equal(MWORDS.termGap("lead"), "Typing into lead's terminal doesn't work from this Studio yet.");
});

test("a stopped seat whose Core still reports 'needs-input' (stale activity after a stop) is stopped, never a prompt with an Answer", async () => {
  const { rowOf } = await import("../web/places/agents/everything.mjs");
  const n = { canonicalSessionName: "intake-a@release-team", logicalId: "lifecycle.ingress-router", runtime: "codex",
    sessionStatus: "exited", intentionallyStopped: true, activityState: { display: "needs-input", needsInput: { reason: "approval" } } };
  const a = agentOf(n, "station-b-host");
  assert.ok(a, "the seat is listed");
  const row = rowOf(a, { machine: "Station B", machineId: "station-b-host", asks: new Map() });
  assert.equal(row.kind, "stopped", `kind ${row.kind}, state ${a.state}, activity ${a.activity}`);
});
