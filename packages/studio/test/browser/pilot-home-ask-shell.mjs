// Real shell and places, synthetic HTTP answers. Every frame has its own shell; sessionStorage is the actual browser store.
const q = new URLSearchParams(location.search), blocked = q.get("blocked") === "1", mode = q.get("mode"), workspace = q.get("workspace");
const ID = "advisor-lead@kernel", OP = "operator-agent@kernel", words = "Plan the weekend", own = "My own unfinished words";
const rows = [], sent = [], nativeFetch = window.fetch.bind(window), checks = [];
const check = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail: String(detail).slice(0,300) });
const wait = ms => new Promise(r => setTimeout(r,ms));
async function until(fn, ms = 4000) { const end = Date.now()+ms; while(Date.now()<end) { if(fn()) return true; await wait(25); } return false; }
if (blocked) Object.defineProperty(window, "localStorage", { configurable: true, get() { throw new DOMException("Blocked in this fixture", "SecurityError"); } });
const agent = (id, logicalId) => ({ id, name: id === ID ? "Advisor" : "Operator", app: "claude", appName: "Claude Code", rig: "kernel", state: "running", capabilities: { conversation: true }, about: { logicalId } });
window.fetch = async (url, init = {}) => {
  const p = new URL(url, location.href).pathname;
  if (!p.startsWith("/api/")) return nativeFetch(url,init);
  let answer = { ok: true, count: 0, items: [], groups: [], apps: [], machines: [], networks: [] };
  if (p === "/api/studio/info") answer = { workspace, lead: OP, writes: true, owner: { name: "Test person" }, teamZone: "UTC", ownerZoneKnown: true };
  else if (p === "/api/studio/agents") answer = { agents: [agent(OP,"operator.agent"),agent(ID,"advisor.lead")], leadUp: true };
  else if (p.endsWith("/press")) answer = { ok: true, empty: true, groups: [], opening: null };
  else if (p.endsWith("/send")) { const body = JSON.parse(init.body); sent.push(body.text); rows.push({ from: "me", text: body.text, at: new Date().toISOString() }); answer = { ok: true, delivered: true }; }
  else if (p.endsWith("/conversation")) answer = { ok: true, canSend: true, messages: [{ from: "agent", text: "Ready", at: new Date().toISOString() }, ...rows] };
  else if (p.endsWith("/sessions")) answer = { ok: true, sessions: [] };
  return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } });
};
try {
  history.replaceState(null,"",mode === "send" ? "/home" : `/agents/${ID}?tab=conv`);
  const shell = await import("/web/shell/app.mjs");
  const box = () => document.querySelector("#send textarea");
  if (mode !== "send") {
    check("Conversation opens",await until(box),document.body.textContent);
    if(mode === "isolate" || mode === "revisit") {
      check(mode === "isolate" ? "another workspace has no draft" : "returning keeps the original draft", box()?.value === (mode === "isolate" ? "" : own), box()?.value);
      await wait(100); check("no arrival send on this visit",sent.length===0,sent); window.fixtureResult=checks;
    } else {
      if(box()) { box().value=own; box().dispatchEvent(new Event("input",{bubbles:true})); }
      shell.go("/home");
    }
  }
  if(mode === "send" || mode === "keep") {
    const form = () => document.querySelector("[data-today-ask]");
    check("Home Ask opens",await until(form),document.body.textContent);
    if(form()) { form().querySelector("textarea").value=`  ${words}  `; form().requestSubmit(); }
    check("Home navigates into the Advisor Conversation",await until(()=>decodeURIComponent(location.pathname) === `/agents/${ID}` && box()),location.href);
    if(mode === "send") {
      check("Home words delivered once",await until(()=>sent.length===1,1500) && sent[0]===words,JSON.stringify(sent));
      shell.go("/home"); await until(form); shell.go(`/agents/${ID}?tab=conv`); await until(box); await wait(150);
      check("a second Conversation visit never repeats the Ask",sent.length===1,JSON.stringify(sent));
    } else {
      check("the person's draft survives the Home Ask",box()?.value===own,box()?.value);
      check("Home never sends over the person's own words",sent.length===0,JSON.stringify(sent));
    }
    window.fixtureResult=checks;
  }
} catch(error) { check("fixture completes",false,error.stack || error); window.fixtureResult=checks; }
