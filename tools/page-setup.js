// Loaded ahead of the page's own scripts by tools/test.mjs. Gives the page a clock, storage and service worker
// that tools/page-tests.js holds, so a test can turn the week and nothing real is read or saved.
(function () {
  "use strict";
  var held = parent.held, Real = Date;
  window.Date = class extends Real {
    constructor() { if (arguments.length) super(...arguments); else super(held.now); }
    static now() { return held.now; }
  };
  function give(on, name, value) { Object.defineProperty(on, name, { configurable: true, get: value }); }
  var storage = {
    getItem: function (k) { return held.kept.hasOwnProperty(k) ? held.kept[k] : null; },
    setItem: function (k, v) { if (held.full) throw new Error("full"); held.kept[k] = String(v); },
    removeItem: function (k) { delete held.kept[k]; }
  };
  give(window, "localStorage", function () { return storage; });
  give(document, "hidden", function () { return held.hidden; });
  give(navigator, "serviceWorker", function () { return held.worker; });
  window.confirm = function () { return true; };
  window.setInterval = function (fn, ms) { if (ms === 60000) held.minute = fn; };
  if (held.sync) {     // the dashboard's stand-in for js/sync.js: only the functions every copy has
    window.RooHQ = {};
    Object.defineProperty(window.RooHQ, "Sync", { get: function () { return held.sync; }, set: function () {} });
  }
})();
