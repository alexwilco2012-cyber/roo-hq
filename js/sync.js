/*
 * sync.js — Life HQ
 * Live sync over Firebase Realtime Database, keyed by a shared "household code".
 *
 * Model: we never sync the whole plan — only the small diff doc (overrides, settings, office
 * days), each field timestamped. On every remote update we merge by timestamp (newest wins);
 * we push our own newer fields back. This converges even with offline edits on both phones.
 *
 * Firebase holds what it is given while offline and sends it later, whatever has changed since. So it is
 * given nothing until this connection has read the shared copy, and when a connection drops it is thrown
 * away, with anything it was still holding. The next one reads the shared copy again, joins it with the plan
 * here, and sends only what is newer here. Unsent changes are safe in the Store all along.
 *
 * Degrades gracefully: with no household code, no connection or no Firebase script, the app just runs
 * locally. The dashboard on the PC serves a file of its own in place of this one, with the same functions.
 */
window.RooHQ = window.RooHQ || {};

(function (RooHQ) {
  "use strict";
  var Store = RooHQ.Store;

  var CODE_KEY = "roohq.household";
  // service-worker.js keeps these two for opening offline. Change the version in both files together.
  var LIBRARY = "https://www.gstatic.com/firebasejs/10.12.2/";
  var SCRIPTS = [LIBRARY + "firebase-app-compat.js", LIBRARY + "firebase-database-compat.js"];
  var SCRIPT_MS = 20000;       // give up on a script that has not arrived by then
  var PATIENCE_MS = 8000;      // "connecting" for this long, then "offline"
  var WAIT_MIN = 5000, WAIT_MAX = 300000;
  var AWAY_MS = 30000;         // away for longer than this, the line may look open but be dead

  var cbs = { onStatus: function () {} };
  var statusValue = "local";   // local | connecting | connected | offline | error
  var code = null;
  var line = null;             // the connection in use: { app, db, ref, info, remote, online, sending, refused, since }
  var lines = 0;
  var announce = false;        // the first read of a household is not news
  var loading = false;
  var slow = false, patience = null;
  var wait = WAIT_MIN, retry = null;

  function isConfigured() { return !!(RooHQ.firebaseConfig && RooHQ.firebaseConfig.databaseURL); }

  // What is wrong with a household code, in words, or "" when it can be used.
  function codeProblem(text) {
    var c = String(text == null ? "" : text).trim();
    if (!c) return "Enter a household code first.";
    if (c.length < 8) return "A household code needs at least 8 characters.";
    if (/[.#$\[\]\/\u0000-\u001f\u007f]/.test(c)) return "A household code cannot have any of these: . # $ [ ] /";
    if (c.length > 200) return "That household code is too long.";
    return "";
  }

  // ---------- status ----------
  function setStatus(s) {
    if (s === statusValue) return;
    statusValue = s;
    cbs.onStatus(s);
  }

  // "connected" is only said once the shared copy has been read and has everything from here.
  function showStatus() {
    if (!code) return setStatus("local");
    if (line && line.refused) return setStatus("error");
    if (line && line.online && line.remote && !line.sending) return setStatus("connected");
    setStatus(navigator.onLine === false || (slow && !(line && line.online)) ? "offline" : "connecting");
  }

  function bePatient() {
    slow = false;
    clearTimeout(patience);
    patience = setTimeout(function () { slow = true; showStatus(); }, PATIENCE_MS);
  }

  // ---------- the Firebase scripts, fetched only when there is a household to connect to ----------
  function libraryReady() { return typeof firebase !== "undefined" && typeof firebase.database === "function"; }

  function addScript(src, done) {
    var el = document.createElement("script"), timer;
    function finish() {
      clearTimeout(timer);
      if (!el) return;
      if (!libraryReady() && el.parentNode) el.parentNode.removeChild(el);
      el = null;
      done();
    }
    el.src = src;
    el.crossOrigin = "anonymous";   // so the service worker can tell a script from an error page
    el.onload = el.onerror = finish;
    timer = setTimeout(finish, SCRIPT_MS);
    document.head.appendChild(el);
  }

  function start() {
    clearTimeout(retry);
    if (!code) return;
    if (libraryReady()) return dial();
    if (loading) return;
    loading = true;
    function loaded() {
      loading = false;
      if (libraryReady()) { wait = WAIT_MIN; start(); } else { slow = true; showStatus(); later(); }
    }
    function database() { if (typeof firebase === "undefined") loaded(); else addScript(SCRIPTS[1], loaded); }
    if (typeof firebase === "undefined") addScript(SCRIPTS[0], database); else database();
  }

  // Try again after a wait that grows each time.
  function later() {
    clearTimeout(retry);
    retry = setTimeout(start, wait);
    wait = Math.min(wait * 2, WAIT_MAX);
  }

  // ---------- one connection ----------
  // Every connection is an app of its own to Firebase, so throwing it away also throws away what it was holding.
  function hangUp() {
    var old = line;
    line = null;
    if (!old) return;
    try { old.ref.off(); old.info.off(); old.db.goOffline(); old.app.delete().catch(function () {}); } catch (e) {}
  }

  function dial() {
    hangUp();
    var mine = line = { remote: null, online: false, sending: 0, refused: false, since: 0 };
    try {
      mine.app = firebase.initializeApp(RooHQ.firebaseConfig, "life-hq-" + (++lines));
      mine.db = mine.app.database();
      mine.ref = mine.db.ref("households/" + code);
      mine.info = mine.db.ref(".info/connected");
      mine.info.on("value", function (snap) {
        if (line !== mine) return;
        if (snap.val()) { mine.online = true; mine.since = Date.now(); showStatus(); }
        else if (mine.online) dropped(mine);
      });
      mine.ref.on("value", function (snap) { if (line === mine) onValue(snap.val()); }, function (err) { refuse(mine, err); });
    } catch (e) { refuse(mine, e); }
    showStatus();
  }

  function dropped(mine) {
    var held = Date.now() - mine.since > 10000;   // a line that keeps dropping at once is not redialled at once
    hangUp();
    bePatient();
    if (held) { wait = WAIT_MIN; dial(); } else later();
    showStatus();
  }

  function refuse(mine, err) {
    if (line !== mine) return;
    mine.refused = true;
    showStatus();
    if (window.console) console.warn("Life HQ sync error:", err && err.code);
  }

  function onValue(remote) {
    line.remote = remote || {};
    var news = announce;
    announce = true;
    Store.mergeRemote(line.remote, news);
    push();
  }

  // Send every field here that is newer than the shared copy, or missing from it.
  function push() {
    var mine = line, up = null;
    if (mine && mine.online && mine.remote && !mine.refused) up = RooHQ.Merge.newerFields(Store.getDoc(), mine.remote);
    if (up && Object.keys(up).length) {
      mine.sending++;
      try {
        mine.ref.update(JSON.parse(JSON.stringify(up))).then(function () {
          mine.sending--;
          if (line === mine) showStatus();
        }, function (err) { mine.sending--; refuse(mine, err); });
      } catch (e) { mine.sending--; refuse(mine, e); }
    }
    showStatus();
  }

  // ---------- used by app.js ----------
  function init(callbacks) {
    if (callbacks) cbs = callbacks;
    Store.onChange(function (ev) {
      if (ev.source !== "local" || !code) return;
      if (line && line.refused && line.remote) line.refused = false;   // one refused change does not hold up the next
      push();
    });

    // A new network, or time in the background, leaves lines that look open but are dead.
    var hiddenAt = 0;
    function again() { if (code) { wait = WAIT_MIN; bePatient(); start(); } }
    window.addEventListener("online", again);
    window.addEventListener("offline", function () { if (line) dial(); showStatus(); });
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) { hiddenAt = Date.now(); return; }
      if (!line || !line.online || line.refused || Date.now() - hiddenAt > AWAY_MS) again();
    });
    cbs.onStatus(statusValue);
  }

  function savedCode() { try { return localStorage.getItem(CODE_KEY) || ""; } catch (e) { return ""; } }

  function autoConnect() {
    var saved = savedCode();
    if (!saved || !isConfigured()) return;
    if (codeProblem(saved)) setStatus("error"); else connect(saved);
  }

  // Returns what is wrong with the code, or "" when it has been saved and is being connected to.
  function connect(householdCode) {
    var bad = isConfigured() ? codeProblem(householdCode) : "Sharing between phones is not set up.";
    if (bad) return bad;
    disconnect(true);
    code = String(householdCode).trim();
    try { localStorage.setItem(CODE_KEY, code); } catch (e) {}
    announce = false;
    wait = WAIT_MIN;
    bePatient();
    showStatus();
    start();
    return "";
  }

  function disconnect(silent) {
    clearTimeout(retry);
    clearTimeout(patience);
    hangUp();
    if (silent) return;
    try { localStorage.removeItem(CODE_KEY); } catch (e) {}
    code = null;
    setStatus("local");
  }

  RooHQ.Sync = {
    init: init,
    autoConnect: autoConnect,
    connect: connect,
    disconnect: disconnect,
    isConfigured: isConfigured,
    codeProblem: codeProblem,
    status: function () { return statusValue; },
    currentCode: function () { return code || savedCode(); }
  };
})(window.RooHQ);
