// js/sync.js on two phones with one shared plan, a clock the tests move, and a stand-in for Firebase.
import vm from "node:vm";
import { makeServer, makeFirebase, makeNet } from "./fake-firebase.mjs";

const CODE = "test-only-0000", PLAN = "households/" + CODE;
const SHARED = ["firebase-config", "seed", "logic", "game", "merge", "store"];

function makeWorld(read) {
  let time = Date.UTC(2026, 11, 28, 9), next = 1;
  const timers = new Map(), server = makeServer();
  const at = (fn, ms) => { timers.set(next, { fn, due: time + (ms || 0) }); return next++; };
  const settle = () => new Promise((r) => setImmediate(r));

  // Moves the clock on, running whatever falls due.
  async function run(ms) {
    const end = time + ms;
    for (;;) {
      await settle();
      let first = null;
      for (const [id, t] of timers) if (t.due <= end && (!first || t.due < timers.get(first).due)) first = id;
      if (!first) break;
      const t = timers.get(first);
      timers.delete(first);
      time = Math.max(time, t.due);
      t.fn();
    }
    time = end;
  }

  function phone(name, { code = CODE, scripts = "ok", behind = 0, kept = new Map() } = {}) {
    const net = makeNet(), handlers = {}, statuses = [], asked = [], news = [];
    const page = vm.createContext({ console: { warn() {} } });
    const on = (type, fn) => { (handlers[type] = handlers[type] || []).push(fn); };
    const firebase = makeFirebase(server, net, (fn) => at(fn, 5), name);
    if (code) kept.set("roohq.household", code);
    const self = {
      net, statuses, asked, news, kept, scripts, page,
      status: () => page.RooHQ.Sync.status(),
      get store() { return page.RooHQ.Store; },
      get sync() { return page.RooHQ.Sync; },
      fire(type) { (handlers[type] || []).forEach((f) => f({})); },
      offline() { net.set(false); page.navigator.onLine = false; self.fire("offline"); },
      online() { net.set(true); page.navigator.onLine = true; self.fire("online"); },
      hide() { page.document.hidden = true; self.fire("visibilitychange"); },
      show() { page.document.hidden = false; self.fire("visibilitychange"); }
    };
    Object.assign(page, {
      window: page,
      navigator: { onLine: true },
      localStorage: { getItem: (k) => (kept.has(k) ? kept.get(k) : null), setItem: (k, v) => { kept.set(k, String(v)); }, removeItem: (k) => { kept.delete(k); } },
      setTimeout: at, clearTimeout: (id) => { timers.delete(id); },
      addEventListener: on,
      document: {
        hidden: false, addEventListener: on, createElement: () => ({}),
        head: {
          appendChild(el) {
            asked.push(el.src);
            el.parentNode = { removeChild() {} };
            if (self.scripts === "never") return;
            at(() => {
              if (self.scripts !== "ok" || !net.up) return el.onerror();
              page.firebase = /database/.test(el.src) ? firebase : { initializeApp: firebase.initializeApp };
              el.onload();
            }, 20);
          }
        }
      }
    });
    page.clockNow = () => time - behind;
    vm.runInContext("Date.now = clockNow", page);
    for (const f of SHARED) vm.runInContext(read(`js/${f}.js`), page, { filename: f });
    page.RooHQ.Seed.START = "20000101";
    page.RooHQ.Store.load();
    vm.runInContext(read("js/sync.js"), page, { filename: "sync" });
    page.RooHQ.Store.onChange((ev) => { if (ev.announce) news.push(...ev.changes); });
    page.RooHQ.Sync.init({ onStatus: (s) => statuses.push(s) });
    page.RooHQ.Sync.autoConnect();
    return self;
  }
  const plan = () => server.data.households && server.data.households[CODE];
  return { server, phone, run, plan };
}

export async function syncTests(read) {
  const results = [];
  const same = (name, a, b) => { const x = JSON.stringify(a), y = JSON.stringify(b); results.push({ name, pass: x === y, detail: `got ${x}, expected ${y}` }); };
  const JOB = "20261228|kitchen-reset|0", OTHER = "20261228|laundry|0";
  const who = (doc, id) => doc && doc.overrides && doc.overrides[id] && doc.overrides[id].assignee && doc.overrides[id].assignee.v;
  const test = async (name, fn) => {
    try { await fn(makeWorld(read), (what, a, b) => same(`${name}: ${what}`, a, b)); }
    catch (e) { results.push({ name, pass: false, detail: String(e && e.stack) }); }
  };

  await test("two phones", async (w, eq) => {
    const a = w.phone("a"), b = w.phone("b");
    await w.run(1000);
    eq("both connected", [a.status(), b.status()], ["connected", "connected"]);
    a.store.setAssignee(JOB, "anna");
    eq("not called synced until it is sent", a.status(), "connecting");
    await w.run(100);
    eq("the change arrives, is announced and is saved", [who(b.store.getDoc(), JOB), b.news.length, a.status()], ["anna", 1, "connected"]);
    eq("it was sent once", w.server.log.length, 1);
  });

  await test("no household", async (w, eq) => {
    const a = w.phone("a", { code: null });
    await w.run(60000);
    eq("nothing is fetched", [a.asked.length, a.status()], [0, "local"]);
    eq("a new code connects and is kept", [a.sync.connect("  " + CODE + " "), a.kept.get("roohq.household")], ["", CODE]);
    await w.run(1000);
    eq("connected", a.status(), "connected");
    a.sync.disconnect();
    eq("disconnecting forgets it", [a.status(), a.sync.currentCode()], ["local", ""]);
    a.store.setName("me", "Al");
    await w.run(1000);
    eq("and nothing more is sent", w.server.log.length, 0);
  });

  await test("scripts that do not load", async (w, eq) => {
    w.server.data = { households: { [CODE]: { settings: { annaName: { v: "Annie", ts: 5 } } } } };
    const a = w.phone("a", { scripts: "fail" });
    await w.run(3000);
    eq("the app says it is offline", a.status(), "offline");
    const before = a.asked.length;
    await w.run(600000);
    const tries = a.asked.length - before;
    eq("it tries again, less and less often", tries >= 5 && tries <= 9, true);
    a.scripts = "ok";
    a.fire("online");
    await w.run(1000);
    eq("a new network connects it at once", [a.status(), a.store.name("anna")], ["connected", "Annie"]);

    const b = w.phone("b", { scripts: "never" });
    await w.run(1000);
    eq("a slow answer is waited for", b.status(), "connecting");
    await w.run(20000);                          // given up on, and not yet asked for again
    b.scripts = "ok";
    b.hide(); b.show();
    await w.run(1000);
    eq("coming back to the app tries again", b.status(), "connected");
  });

  await test("an old change made offline", async (w, eq) => {
    const a = w.phone("a"), b = w.phone("b");
    await w.run(1000);
    a.offline();
    await w.run(1000);
    a.store.setAssignee(JOB, "me");
    a.store.setAssignee(OTHER, "both");
    eq("offline is said", a.status(), "offline");
    await w.run(60000);
    b.store.setAssignee(JOB, "anna");           // later, on the other phone
    await w.run(1000);
    b.offline();                                // and that phone is put away, so it cannot put things right
    a.online();
    await w.run(1000);
    eq("does not replace the newer one", [who(w.plan(), JOB), who(a.store.getDoc(), JOB)], ["anna", "anna"]);
    eq("was never sent", w.server.log.filter((l) => l.phone === "a" && Object.keys(l.up).some((k) => k.includes(JOB))).length, 0);
    eq("the other change made offline still arrives", [who(w.plan(), OTHER), a.status()], ["both", "connected"]);
  });

  await test("a connection that has gone without saying so", async (w, eq) => {
    const a = w.phone("a"), b = w.phone("b");
    await w.run(1000);
    a.net.cut();
    a.store.setAssignee(JOB, "me");
    a.store.setAssignee(OTHER, "both");
    await w.run(1000);
    eq("is not called synced", a.status(), "connecting");
    await w.run(60000);
    b.store.setAssignee(JOB, "anna");
    await w.run(1000);
    a.net.set(false);                            // now it notices
    await w.run(20000);
    eq("then says offline", a.status(), "offline");
    a.net.set(true);
    await w.run(400000);
    eq("the older change is dropped, the other arrives", [who(w.plan(), JOB), who(w.plan(), OTHER), who(a.store.getDoc(), JOB), a.status()], ["anna", "both", "anna", "connected"]);
  });

  await test("reconnecting when nothing changed elsewhere", async (w, eq) => {
    const a = w.phone("a");
    a.store.setAssignee(JOB, "both");
    await w.run(1000);
    a.offline();
    a.store.setAssignee(JOB, "anna");
    await w.run(5000);
    a.online();
    await w.run(1000);
    eq("a change made offline is still sent", [who(w.plan(), JOB), a.status()], ["anna", "connected"]);
  });

  await test("closed while offline", async (w, eq) => {
    const a = w.phone("a");
    await w.run(1000);
    a.offline();
    a.store.setAssignee(JOB, "anna");
    await w.run(1000);
    const again = w.phone("a2", { kept: a.kept });
    await w.run(1000);
    eq("the change is sent the next time the app opens", [who(w.plan(), JOB), again.status()], ["anna", "connected"]);
  });

  await test("reading first", async (w, eq) => {
    w.server.data = { households: { [CODE]: { settings: { annaName: { v: "Annie", ts: 5 } } } } };
    w.server.slowReads = true;
    const a = w.phone("a");
    await w.run(1000);
    a.store.setAssignee(JOB, "anna");
    a.store.setName("anna", "Ann");
    await w.run(30000);
    eq("nothing is sent before the shared copy is read", [w.server.log.length, a.status()], [0, "connecting"]);
    w.server.answerReads();
    await w.run(1000);
    eq("then all of it is", [who(w.plan(), JOB), w.plan().settings.annaName.v, a.status(), a.news.length], ["anna", "Ann", "connected", 0]);
  });

  await test("coming back to the app", async (w, eq) => {
    const a = w.phone("a"), b = w.phone("b");
    await w.run(1000);
    a.net.cut();
    a.hide();
    b.store.setAssignee(JOB, "anna");
    await w.run(3600000);
    a.net.up = true;                             // the network is back, but the old line is dead and has not noticed
    a.show();
    await w.run(1000);
    eq("reads the shared copy again", [who(a.store.getDoc(), JOB), a.status(), a.news.length], ["anna", "connected", 1]);
  });

  await test("a phone whose clock is slow", async (w, eq) => {
    const a = w.phone("a"), b = w.phone("b", { behind: 600000 });
    await w.run(1000);
    a.store.setAssignee(JOB, "anna");
    await w.run(1000);
    b.store.setAssignee(JOB, "me");
    await w.run(1000);
    eq("can still change what the other changed", [who(w.plan(), JOB), who(a.store.getDoc(), JOB), who(b.store.getDoc(), JOB)], ["me", "me", "me"]);
  });

  await test("a household code Firebase would refuse", async (w, eq) => {
    const a = w.phone("a", { code: null });
    const codes = ["", "short", "oak.1234567", "oak#1234567", "oak$1234567", "oak[1234567", "oak]1234567", "oak/1234567"];
    eq("is turned down in words", codes.map((c) => a.sync.connect(c)).every((s) => /^(Enter a household|A household code)/.test(s)), true);
    eq("is not kept", [a.kept.has("roohq.household"), a.status()], [false, "local"]);
    const b = w.phone("b", { code: "oak.1234567" });
    await w.run(1000);
    eq("one already saved does not stop the app", [b.status(), b.asked.length], ["error", 0]);
    eq("and can be put right", [b.sync.connect(CODE), (await w.run(1000), b.status())], ["", "connected"]);
    b.sync.connect("bad/code/here");
    eq("a bad one leaves the good one alone", [b.sync.currentCode(), b.status()], [CODE, "connected"]);
  });

  await test("a write that is refused", async (w, eq) => {
    const a = w.phone("a");
    await w.run(1000);
    let asked = 0;
    w.server.refuse = () => { asked++; return true; };
    a.store.setAssignee(JOB, "anna");
    await w.run(60000);
    eq("is said, and not sent over and over", [a.status(), asked <= 3, who(a.store.getDoc(), JOB)], ["error", true, "anna"]);
    w.server.refuse = () => false;
    a.store.setAssignee(OTHER, "me");
    await w.run(1000);
    eq("goes with the next change", [who(w.plan(), JOB), who(w.plan(), OTHER), a.status()], ["anna", "me", "connected"]);
  });

  return results;
}
