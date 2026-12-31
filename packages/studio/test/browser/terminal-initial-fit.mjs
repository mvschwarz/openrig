// A fresh terminal's first box report follows its initial layout, including a footer or scrollbar
// giving back 24px. Use the native observer and actual xterm paint; settle that first delivery
// across the readable-fit threshold. No daemon or real agent input.
import "./terminal.mjs";
import { FONT_READABLE } from "/web/places/agents/term-fit.mjs";

const NativeObserver = globalThis.ResizeObserver;
window.harness.run = async () => {
  let settled = false;
  globalThis.ResizeObserver = class extends NativeObserver {
    constructor(fn) {
      super((entries, observer) => {
        if (!settled && entries.some((e) => e.target.id === "tv")) {
          settled = true;
          document.querySelector("#tv").style.height = "312px";
        }
        fn(entries, observer);
      });
    }
  };
  try {
    await window.harness.open({ geometry: { cols: 80, rows: 24 }, width: 900, height: 700, stream: ["X".repeat(80)] });
    const screen = document.querySelector(".xterm-screen"), box = document.querySelector("#tv");
    const detail = { screen: screen?.getBoundingClientRect().height, box: box?.clientHeight, settled };
    const out = [{ name: "the first settled layout fits a readable screen after a 24px change",
      ok: settled && window.harness.fontPx() >= FONT_READABLE && detail.screen <= detail.box + 1, detail: JSON.stringify(detail) }];
    const height = detail.screen;
    await new Promise((r) => setTimeout(r, 300));
    out.push({ name: "the fit stays steady after the initial layout", ok: screen?.getBoundingClientRect().height === height,
      detail: String(screen?.getBoundingClientRect().height) });
    out.push({ name: "Watch keeps the agent's 80x24 geometry and sends no fit",
      ok: window.harness.rows().length === 24 && window.harness.rowText(0).length === 80 && !window.harness.H.sent.some((v) => {
        try { return JSON.parse(v).type === "fit"; } catch { return false; }
      }), detail: JSON.stringify(window.harness.H.sent) });
    return out;
  } finally { globalThis.ResizeObserver = NativeObserver; }
};
window.harnessReady = true;
