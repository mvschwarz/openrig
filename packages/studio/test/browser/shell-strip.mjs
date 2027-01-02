// The shell's left strip (web/shell/app.mjs): a Needs you count that changes while a keyboard reader is on an icon leaves their focus there.
// The whole app runs here over a fake fetch; nothing talks to a daemon.
let count = 3;
const answer = (path) => (path.startsWith("/api/places/needs/badge") ? { count } : path === "/api/studio/info" ? { workspace: "harness" } : { ok: true, items: [], agents: [], machines: [] });
window.fetch = async (url) => new Response(JSON.stringify(answer(new URL(url, location.href).pathname)), { headers: { "content-type": "application/json" } });

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const icon = (place) => document.querySelector(`openrig-shell > [slot="tools"][data-place="${place}"]`);
const counted = async (n) => { for (let t = 0; t < 5000 && icon("needs")?.querySelector(".badge")?.textContent !== String(n); t += 50) await wait(50); return icon("needs")?.querySelector(".badge")?.textContent; };

window.harness = { run: async () => {
  const out = [], check = (name, ok, detail = "") => out.push({ name, ok: !!ok, detail: String(detail) });
  history.replaceState(null, "", "/people");
  const { render } = await import("/web/shell/app.mjs");
  check("the strip shows Needs you's count", await counted(3) === "3", await counted(3));
  for (const place of ["needs", "work"]) {
    const was = icon(place); was.focus();
    count++; document.dispatchEvent(new CustomEvent("studio-person-changed"));   // the counts are read again on the next draw
    await render();
    check(`the count changes to ${count}`, await counted(count) === String(count), icon("needs")?.textContent);
    check(`focus stays on the ${place} icon`, !!icon(place) && document.activeElement === icon(place), document.activeElement?.outerHTML.slice(0, 80));
  }
  return out;
} };
window.harnessReady = true;
