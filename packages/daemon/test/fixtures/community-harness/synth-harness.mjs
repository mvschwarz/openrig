// A synthetic community harness for the community-harness runtime tests. It runs in the seat's pane as a Node process and
// reads one line at a time, skipping the envelope lines `rig send` adds: "busy" prints changing output for a few seconds, "ask" shows an approval prompt, "quit"
// exits back to the shell, and anything else is echoed back.
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const write = (text) => process.stdout.write(text);
write("synth-harness 1.0 started\napp> ");
if (process.env.OPENRIG_FIRST_INPUT) {
  const text = readFileSync(process.env.OPENRIG_FIRST_INPUT, "utf8");
  writeFileSync(`${process.env.OPENRIG_FIRST_INPUT}.received`, text, { mode: 0o600 });
  write("first input received at launch\n");
}
const rl = createInterface({ input: process.stdin });
let asking = false;
// `rig send` wraps a message in a short envelope (sender lines, a separator, a reply line). Those lines aren't input.
// Every reply line starts with "↩", whatever it says (a plain shell's names its return route, or why there's none).
const envelope = /^(From:|To:|Sent:|---|↩)/;
rl.on("line", (line) => {
  const text = line.trim();
  if (!text || envelope.test(text)) return;
  // An answered prompt clears the screen, as apps redraw after an approval.
  if (asking) { asking = false; write(`\x1b[2J\x1b[Hanswered: ${text}\napp> `); return; }
  if (text === "quit") { write("bye\n"); process.exit(0); }
  if (text === "ask") { asking = true; write("Do you want to proceed? (y/n) "); return; }
  if (text === "busy") {
    let n = 0;
    const timer = setInterval(() => {
      write(`working step ${++n}\n`);
      if (n >= 12) { clearInterval(timer); write("done\napp> "); }
    }, 500);
    return;
  }
  write(`got: ${text}\napp> `);
});
