// service-worker.js with a stand-in for the browser's cache and network.
import vm from "node:vm";

const HOME = "https://example.test/app/";
const LIB = "https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js";

class Req { constructor(url, o = {}) { this.url = new URL(url, HOME).href; this.method = o.method || "GET"; this.cache = o.cache; } }
class Resp { constructor(text, status = 200) { this.text = text; this.status = status; this.ok = status === 200; } clone() { return this; } }

function makeBrowser(caches = new Map()) {
  const asked = [], net = { get: (href) => new Resp("new " + href.replace(HOME, "")) };
  const url = (r) => new URL(typeof r === "string" ? r : r.url, HOME).href;
  const fetch = async (r) => { asked.push(url(r)); const x = net.get(url(r)); if (!x) throw new TypeError("no network"); return x; };
  const open = (name) => {
    if (!caches.has(name)) caches.set(name, new Map());
    const c = caches.get(name);
    return {
      async addAll(rs) {
        const got = await Promise.all(rs.map(async (r) => { const x = await fetch(r); if (!x.ok) throw new TypeError("bad status"); return [url(r), x]; }));
        got.forEach(([k, v]) => c.set(k, v));
      },
      async match(r) { return c.get(url(r)); },
      async put(r, x) { c.set(url(r), x); }
    };
  };
  return { caches, asked, net, fetch, api: { open: async (n) => open(n), has: async (n) => caches.has(n), keys: async () => [...caches.keys()], delete: async (n) => caches.delete(n) } };
}

function start(source, browser) {
  const handlers = {}, self = { registration: { scope: HOME }, skipped: 0, claimed: 0, addEventListener: (t, f) => { handlers[t] = f; }, clients: { claim() { self.claimed++; } } };
  self.skipWaiting = async () => { self.skipped++; };
  vm.runInNewContext(source, { self, caches: browser.api, fetch: browser.fetch, Request: Req, URL, Promise, location: new URL(HOME) });
  const extend = async (type, e = {}) => { let p; await handlers[type]({ ...e, waitUntil: (x) => { p = x; } }); return p; };
  return {
    self,
    install: () => extend("install"), activate: () => extend("activate"), message: (data) => extend("message", { data }),
    get: async (href, method) => { let p = null; handlers.fetch({ request: new Req(href, { method }), respondWith: (x) => { p = x; }, waitUntil() {} }); return p && (await p); }
  };
}

export async function workerTests(read) {
  const source = read("service-worker.js"), results = [];
  const eq = (name, a, b) => { const x = JSON.stringify(a), y = JSON.stringify(b); results.push({ name, pass: x === y, detail: `got ${x}, expected ${y}` }); };

  // Every file the page asks for is in the set.
  const b = makeBrowser(), w = start(source, b);
  await w.install();
  const set = [...b.caches.get("roohq-v26").keys()].map((u) => u.replace(HOME, ""));
  const wanted = [...read("index.html").matchAll(/(?:src|href)="([^"#:]+)"/g)].map((m) => m[1]);
  eq("the set has every file of the page", wanted.filter((f) => !set.includes(f)), []);
  eq("a first install does not hurry", w.self.skipped, 0);
  await w.activate();

  b.asked.length = 0;
  eq("own files come from the set at once", [(await w.get(HOME)).text, (await w.get("js/app.js?x=1")).text, b.asked.length], ["new index.html", "new js/app.js", 0]);
  eq("other pages and sites are left alone", [await w.get("tests.html"), await w.get("https://example.com/x.js"), await w.get("js/app.js", "POST")], [null, null, null]);
  b.net.get = () => new Resp("error page", 500);
  await w.get("js/app.js");
  eq("nothing is replaced one file at a time", (await w.get("js/app.js")).text, "new js/app.js");

  // Firebase's scripts.
  eq("an error is not kept", [(await w.get(LIB)).status, b.caches.get("roohq-firebase-10.12.2").size], [500, 0]);
  b.net.get = () => new Resp("library");
  await w.get(LIB);
  b.net.get = () => null;
  eq("a script that arrived is kept", (await w.get(LIB)).text, "library");
  eq("sync.js asks for the version that is kept", read("js/sync.js").includes('"https://www.gstatic.com/firebasejs/10.12.2/"'), true);

  // One bad file means no new version at all.
  const bad = makeBrowser(), wBad = start(source, bad);
  bad.net.get = (href) => new Resp("x", href.endsWith("store.js") ? 404 : 200);
  let failed = false;
  await wBad.install().catch(() => { failed = true; });
  eq("a file that fails stops the whole install", [failed, bad.caches.get("roohq-v26").size], [true, 0]);
  const noLib = makeBrowser(), wNoLib = start(source, noLib);
  noLib.net.get = (href) => (href.startsWith(HOME) ? new Resp("x") : null);
  await wNoLib.install();
  eq("Firebase being away does not", noLib.caches.get("roohq-v26").size, set.length);

  // From the version before, which must be taken over from at once.
  const old = makeBrowser(new Map([["roohq-v24", new Map([[HOME + "js/app.js", new Resp("old")]])], ["another-app", new Map()], ["roohq-firebase-10.12.2", new Map()]]));
  const wOld = start(source, old);
  await wOld.install();
  eq("version 24 is taken over from at once", wOld.self.skipped, 1);
  await wOld.activate();
  eq("only this app's old files are cleared away", [...old.caches.keys()].sort(), ["another-app", "roohq-firebase-10.12.2", "roohq-v26"]);
  eq("and the page is served whole", (await wOld.get("js/app.js")).text, "new js/app.js");

  // Later versions wait to be told.
  const later = start(source.replace("roohq-v26", "roohq-v27"), b);
  b.net.get = (href) => new Resp("newer " + href);
  await later.install();
  eq("a later version waits", [later.self.skipped, (await w.get("js/app.js")).text], [0, "new js/app.js"]);
  later.message("anything");
  eq("for the right word", later.self.skipped, 0);
  later.message("switch");
  eq("and then switches", later.self.skipped, 1);
  return results;
}
