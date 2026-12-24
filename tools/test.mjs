// Runs every test of Life HQ: node tools/test.mjs
//   1. js/tests.js            the plan, points, merging and saving
//   2. tools/sync-tests.mjs   js/sync.js on two phones, with a stand-in for Firebase
//   3. tools/worker-tests.mjs service-worker.js, with a stand-in for the browser's cache
//   4. tools/page-tests.js    the page itself, and js/tests.js again with its form tests, in Edge or Chrome
// Nothing is installed, and nothing connects to a real household.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { syncTests } from "./sync-tests.mjs";
import { workerTests } from "./worker-tests.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
let failed = 0;

function report(title, results, note) {
  const bad = results.filter((r) => !r.pass);
  failed += bad.length;
  console.log(`${bad.length || !results.length ? "FAIL" : "ok  "} ${title}: ${results.length - bad.length} of ${results.length} passed${note ? " (" + note + ")" : ""}`);
  bad.forEach((r) => console.log(`       ${r.name}: ${r.detail}`));
  if (!results.length) failed++;
}

// 1. The shared files, as the other apps load them: no page at all.
function plainTests() {
  const kept = new Map();
  const window = { localStorage: { getItem: (k) => (kept.has(k) ? kept.get(k) : null), setItem: (k, v) => { kept.set(k, String(v)); }, removeItem: (k) => { kept.delete(k); } } };
  const context = vm.createContext({ window, localStorage: window.localStorage, console, document: { getElementById: () => null } });
  for (const f of ["seed", "logic", "game", "merge", "store"]) vm.runInContext(read(`js/${f}.js`), context, { filename: `js/${f}.js` });
  context.RooHQ = window.RooHQ;
  vm.runInContext(read("js/tests.js"), context, { filename: "js/tests.js" });
  return window.__rooTests.results;
}

// 4. The page, in a real browser with no window.
function findBrowser() {
  const { PROGRAMFILES: a, "PROGRAMFILES(X86)": b, LOCALAPPDATA: c } = process.env;
  return [process.env.BROWSER_PATH,
    ...[b, a].filter(Boolean).map((d) => path.join(d, "Microsoft/Edge/Application/msedge.exe")),
    ...[a, b, c].filter(Boolean).map((d) => path.join(d, "Google/Chrome/Application/chrome.exe")),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/google-chrome", "/usr/bin/chromium"].find((f) => f && fs.existsSync(f));
}

function pageTests(browser) {
  const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".png": "image/png", ".webmanifest": "application/manifest+json" };
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "life-hq-test-"));
  return new Promise((resolve) => {
    let child, timer;
    const server = http.createServer((req, res) => {
      const url = req.url.split("?")[0];
      if (url === "/results") {
        let body = "";
        req.on("data", (d) => { body += d; }).on("end", () => { res.end(); finish(JSON.parse(body)); });
        return;
      }
      const send = (type, text) => res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" }).end(text);
      if (url === "/run") return send(types[".html"], '<!DOCTYPE html><meta charset="utf-8"><body><script src="/tools/page-tests.js"></script>');
      // The page as it is, with a clock and storage the tests can set, loaded ahead of its own scripts.
      if (url === "/app") return send(types[".html"], read("index.html").replace("<head>", '<head><base href="/"><script src="/tools/page-setup.js"></script>'));
      const file = path.join(root, decodeURIComponent(url));
      if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return res.writeHead(404).end();
      send(types[path.extname(file)] || "application/octet-stream", fs.readFileSync(file));
    });
    function finish(results) {
      clearTimeout(timer);
      server.close();
      server.closeAllConnections();
      child.once("exit", () => {
        try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* Windows may still hold a file; it is in the temp folder */ }
        resolve(results);
      });
      // On Windows, ending the browser alone would leave its helpers running.
      if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" }); else child.kill();
    }
    server.listen(0, "127.0.0.1", () => {
      child = spawn(browser, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-background-networking",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost", `--user-data-dir=${profile}`, "--window-size=1000,1000", `http://localhost:${server.address().port}/run`], { stdio: "ignore" });
      child.on("error", (e) => finish({ page: [{ name: "browser", pass: false, detail: String(e) }], forms: [] }));
      timer = setTimeout(() => finish({ page: [{ name: "browser", pass: false, detail: "no answer in 60 seconds" }], forms: [] }), 60000);
    });
  });
}

report("plan, points, merging and saving", plainTests());
report("syncing", await syncTests(read));
report("service worker", await workerTests(read));
const browser = process.argv.includes("--no-browser") ? null : findBrowser();
if (browser) {
  const { page, forms, notRun } = await pageTests(browser);
  report("tests.html", forms, notRun);
  report("the page", page, path.basename(browser));
} else {
  console.log("SKIP the page and form tests: Edge or Chrome was not found (set BROWSER_PATH to one)");
}
console.log(failed ? `${failed} failed` : "All passed");
process.exitCode = failed ? 1 : 0;
