// Uses the page as a person would, in a frame the size of a phone. Run by tools/test.mjs.
(async function () {
  "use strict";
  var results = [];
  function same(name, a, b) {
    var x = JSON.stringify(a), y = JSON.stringify(b);
    results.push({ name: name, pass: x === y, detail: "got " + x + ", expected " + y });
  }
  function yes(name, ok, detail) { results.push({ name: name, pass: !!ok, detail: detail === undefined ? "" : JSON.stringify(detail) }); }
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function fakeWorker() {
    var on = [], w = {
      controller: {}, sent: [], updates: 0, options: null,
      reg: { waiting: null, installing: null, addEventListener: function () {}, update: function () { w.updates++; return Promise.resolve(); } },
      addEventListener: function (t, f) { on.push(f); },
      register: function (url, o) { w.options = o; return Promise.resolve(w.reg); },
      change: function () { on.splice(0).forEach(function (f) { f(); }); }
    };
    return w;
  }
  function ready(w) { return { postMessage: function (m) { w.sent.push(m); } }; }

  // Opens the page at a time, with what the phone has saved.
  async function open(when, o) {
    o = o || {};
    window.held = { now: when.getTime(), kept: Object.assign({ "roohq.phoneOwner": "me" }, o.kept), hidden: false, worker: o.worker || fakeWorker(), sync: o.sync };
    document.querySelectorAll("iframe").forEach(function (f) { f.remove(); });
    var frame = document.createElement("iframe"), p = { loads: 0 };
    frame.style.cssText = "border:0;width:" + (o.width || 390) + "px;height:844px";
    var loaded = new Promise(function (r) { frame.addEventListener("load", function () { p.loads++; p.win = frame.contentWindow; p.doc = p.win.document; r(); }); });
    frame.src = "/app";
    document.body.appendChild(frame);
    await loaded;
    await wait(90);
    p.$ = function (s) { return p.doc.querySelector(s); };
    p.all = function (s) { return [].slice.call(p.doc.querySelectorAll(s)); };
    p.text = function (s) { return p.$(s).textContent.replace(/\s+/g, " ").trim(); };
    p.store = p.win.RooHQ.Store;
    p.away = function () { held.hidden = true; p.doc.dispatchEvent(new Event("visibilitychange")); };
    p.back = function () { held.hidden = false; p.doc.dispatchEvent(new Event("visibilitychange")); };
    p.touch = function () { p.doc.body.dispatchEvent(new Event("pointerdown", { bubbles: true })); };
    p.remote = function (d) { p.store.mergeRemote(d, true); };
    return p;
  }
  function today(p) { return p.$(".today-pill") ? p.$(".today-pill").closest(".day-head").querySelector("b").textContent : null; }
  function later() { return { ts: held.now + 60000 }; } // the clock here stands still, so changes made on this phone run a little ahead of it
  function field(v) { return Object.assign({ v: v }, later()); }

  async function run() {
    var SUNDAY = new Date(2027, 0, 3, 23, 0), MONDAY = new Date(2027, 0, 4, 0, 1), THURSDAY = new Date(2026, 11, 31, 16, 0);
    var p, q;

    // ---- the week and the clock ----
    p = await open(SUNDAY);
    same("clock: opens on the week and the day", [p.text("#weekRange"), today(p)], ["28 Dec – 3 Jan", "Sunday"]);
    held.now = MONDAY.getTime();
    held.minute();
    same("clock: left open, it moves on to the new week", [p.text("#weekRange"), p.text("#weekSub"), today(p)], ["4 Jan – 10 Jan", "This week", "Monday"]);
    await wait(1500);
    same("clock: and shows the new day from the top", p.win.scrollY, 0);

    p = await open(SUNDAY);
    p.away();
    held.now = new Date(2027, 0, 6, 8, 0).getTime();
    p.back();
    same("clock: so does coming back to it days later", [p.text("#weekRange"), today(p)], ["4 Jan – 10 Jan", "Wednesday"]);

    p = await open(SUNDAY);
    p.$("#prevWeek").click();
    held.now = MONDAY.getTime();
    held.minute();
    same("clock: a week being looked at on purpose stays", [p.text("#weekRange"), today(p)], ["21 Dec – 27 Dec", null]);
    p.$("#weekLabelBtn").click();
    same("clock: and the label goes to the real one", p.text("#weekRange"), "4 Jan – 10 Jan");

    p = await open(THURSDAY);
    yes("clock: dinner is due", /Dinner due 17:30/.test(p.text("#rooDay")), p.text("#rooDay"));
    held.now = new Date(2026, 11, 31, 19, 0).getTime();
    held.minute();
    yes("clock: and marked late once it is", /Dinner not ticked, was due 17:30/.test(p.text("#rooDay")), p.text("#rooDay"));

    // ---- the folding header ----
    for (var width of [390, 320]) {
      p = await open(THURSDAY, { width: width });
      var bottom = p.$("#filterRow").getBoundingClientRect().bottom, day = p.$(".today-pill").closest(".day-head").getBoundingClientRect().top;
      yes(width + ": folded, what stays is no taller than 190", bottom <= 190.5, bottom);
      yes(width + ": today starts right under it", Math.abs(day - bottom) < 2, [day, bottom]);
      yes(width + ": nothing is wider than the screen", p.doc.documentElement.scrollWidth <= width, p.doc.documentElement.scrollWidth);
      var line = p.$("#scoreLine").getBoundingClientRect(), hit = p.doc.elementFromPoint(line.left + 40, line.top + line.height / 2);
      yes(width + ": the thin line is in view", p.$("#scoreLine").contains(hit), hit && hit.className);
      var first = p.$(".day-head"), jumps = 0, was = null, start;
      for (var y = 0; y <= 260; y += 4) {
        p.win.scrollTo(0, y);
        var place = first.getBoundingClientRect().top + p.win.scrollY;
        if (y === 0) start = place; else if (Math.abs(place - start) > 0.6) jumps++;
      }
      same(width + ": the list never jumps as it folds", jumps, 0);
      p.win.scrollTo(0, 0);
      var board = p.$("#scoreboard").getBoundingClientRect();
      yes(width + ": at the top the whole scoreboard shows", p.$("#scoreboard").contains(p.doc.elementFromPoint(board.left + 40, board.top + 14)) && p.$("#filterRow").getBoundingClientRect().top >= board.bottom - 1);
    }
    p.$("#scoreLine").click();
    same("thin line: opens the rewards", p.$("#rewardsSheet").hidden, false);

    // ---- big enough to touch ----
    function small(p) {
      return p.all("button, input, select, textarea, .toggle, .day-chip, [role=button]").filter(function (e) {
        var r = e.getBoundingClientRect();
        if (!r.width || !r.height || e.type === "checkbox") return false;
        return r.width < 43.4 || r.height < 43.4 || (/INPUT|SELECT|TEXTAREA/.test(e.nodeName) && parseFloat(p.win.getComputedStyle(e).fontSize) < 16);
      }).map(function (e) { return e.id || e.className; });
    }
    for (width of [390, 320]) {
      p = await open(THURSDAY, { width: width });
      p.$(".bonus-toggle").click();
      same(width + ": every control on the plan is big enough", small(p), []);
      p.store.addShopping("Milk", "me");
      p.$("#rewardsSheet").hidden = false;
      p.$("#scoreboard").click();
      p.$('[data-act="edit-rewards"]').click();
      p.all(".sheet").forEach(function (s) { s.hidden = s.id === "whoSheet"; });
      p.$("#addChoreBtn").click();
      p.$("#choreSchedule").value = "daily";
      p.$("#choreSchedule").dispatchEvent(new Event("change"));
      same(width + ": and on every sheet", small(p), []);
    }

    // ---- opening on today ----
    p = await open(new Date(2026, 11, 31, 19, 0), { width: 390 });   // both meals are late, which makes the header two lines tall at 390 and one at 760
    function todayGap() { return Math.round(p.$(".today-pill").closest(".day-head").getBoundingClientRect().top - p.$("#filterRow").getBoundingClientRect().bottom); }
    var frame = document.querySelector("iframe");
    frame.style.width = "760px";
    await wait(120);
    same("open: still on today when the page gets its width late", Math.abs(todayGap()) < 2, true);
    frame.style.width = "390px";
    await wait(120);
    same("open: however often", Math.abs(todayGap()) < 2, true);
    p.away();
    held.now = new Date(2027, 0, 1, 9, 0).getTime();
    p.back();
    await wait(1500);
    frame.style.width = "760px";
    await wait(120);
    same("open: the next day it is that day", [today(p), Math.abs(todayGap()) < 2], ["Friday", true]);
    p.touch();
    p.win.scrollTo(0, 300);
    var stay = p.win.scrollY;
    frame.style.height = "700px";
    await wait(120);
    same("open: but not once the page is being used", p.win.scrollY, stay);

    // ---- redrawing keeps what is being done ----
    p = await open(THURSDAY);
    p.$("#scoreboard").click();
    p.$('[data-act="edit-rewards"]').click();
    var box = p.$('.reward-edit[data-kind="personal"] .rw-title'), key = box.closest(".reward-edit").getAttribute("data-key");
    box.focus();
    box.value = "Half typed";
    box.setSelectionRange(2, 4);
    var add = p.$('.reward-edit.add[data-kind="team"] .rw-title');
    add.value = "Also half";
    p.remote({ rewards: { "rw-9": field({ kind: "personal", title: "From the other phone", cost: 1 }) } });
    var titles = p.all(".rw-title").map(function (i) { return i.value; });
    same("redraw: a half-typed reward is kept when the other phone changes one", [box.value, add.value, p.doc.activeElement === box, box.selectionStart, titles.indexOf("From the other phone") >= 0], ["Half typed", "Also half", true, 2, true]);
    p.all('.reward-edit[data-key="' + key + '"] [data-act="reward-save"]')[0].click();
    same("rewards: saving one keeps the others being typed", [p.store.getRewards().filter(function (r) { return r.key === key; })[0].title, add.value], ["Half typed", "Also half"]);
    p.$('.reward-edit.add[data-kind="team"] [data-act="reward-add"]').click();
    same("rewards: adding one empties its box", [add.value, p.store.getRewards().some(function (r) { return r.title === "Also half"; })], ["", true]);

    p = await open(THURSDAY);
    var card = p.all(".chore").filter(function (c) { return c.getBoundingClientRect().top > 300; })[0], at = card.getBoundingClientRect().top, tick = card.querySelector(".done-btn");
    tick.focus();
    p.remote({ holidays: { "2026-12-29": field({ by: "anna", at: 1, name: "Off" }) }, oneoffs: { "job-1": field({ title: "New one", due: "2026-12-28", who: "both", minutes: 5, at: 1, by: "anna" }) } });
    yes("redraw: changes further up do not move the page", Math.abs(card.getBoundingClientRect().top - at) < 1 && p.doc.contains(card), [at, card.getBoundingClientRect().top]);
    await wait(100);
    yes("redraw: nor does the browser move it afterwards", Math.abs(card.getBoundingClientRect().top - at) < 1, [at, card.getBoundingClientRect().top]);
    same("redraw: the focus stays where it was", p.doc.activeElement === tick, true);
    var title = card.querySelector(".chore-title").textContent;
    same("tick: its label names the job", tick.getAttribute("aria-label"), "Mark done: " + title);
    tick.click();
    same("tick: still the same button afterwards", [p.doc.activeElement === tick, tick.getAttribute("aria-label"), card.classList.contains("done")], [true, "Mark not done: " + title, true]);
    tick.click();
    function press(el, x) { el.dispatchEvent(new p.win.MouseEvent("click", { bubbles: true, detail: 1, clientX: x, clientY: 300 })); }
    press(tick, 40);
    press(tick, 44);
    same("tick: a double tap ticks once", card.classList.contains("done"), true);
    await wait(400);
    press(tick, 40);
    same("tick: a later tap takes it off", card.classList.contains("done"), false);
    var open2 = p.all(".chore:not(.done) .done-btn").slice(0, 2);
    press(open2[0], 80);
    press(open2[1], 120);
    same("tick: two jobs one after the other both count", open2.map(function (b) { return b.closest(".chore").classList.contains("done"); }), [true, true]);
    p.store.addShopping("Milk", "me");
    p.store.addShopping("Bread", "me");
    p.$("#shoppingBtn").click();
    press(p.$(".shop-tick"), 40);
    press(p.$(".shop-tick"), 40);
    same("shopping: a double tap does not tick the item that moves up", p.store.getShopping().map(function (i) { return [i.text, i.done]; }), [["Bread", false], ["Milk", true]]);
    p.$('[data-close="shopping"]').click();

    // ---- messages ----
    p = await open(THURSDAY);
    p.$("#addChoreBtn").click();
    p.$("#choreTitle").value = "Water the plants";
    p.$("#choreSchedule").value = "daily";
    p.$("#saveChoreBtn").click();
    same("message: a new job", p.text("#toast"), "Chore added.");
    var own = p.store.getCustomTemplates()[0].key;
    p.$('[data-k="day3"] .bonus-toggle').click();
    p.$('.edit-btn[data-key="' + own + '"]').click();
    p.$("#choreTitle").value = "Water all the plants";
    p.$("#saveChoreBtn").click();
    same("message: a job of their own changed", [p.text("#toast"), p.store.getCustomTemplates()[0].title], ["Chore updated.", "Water all the plants"]);
    p.$('.edit-btn[data-key="kitchen-reset"]').click();
    p.$("#choreNotes").value = "x";
    p.$("#saveChoreBtn").click();
    same("message: a built-in job changed", p.text("#toast"), "Chore updated.");

    p.$("#shoppingBtn").click();
    p.store.addShopping("Milk", "me");
    p.store.addShopping("Bread", "me");
    p.$(".shop-x").click();
    same("shopping: × offers a way back", [p.text("#toast"), p.store.getShopping().length], ["Removed “Milk”.Undo", 1]);
    p.$("#toast button").click();
    same("shopping: Undo puts it back", [p.store.getShopping().map(function (i) { return i.text; }), p.$("#toast").hidden], [["Milk", "Bread"], true]);
    p.$(".shop-tick").click();
    p.$(".shop-tick").click();
    p.$('[data-shop="bought"]').click();
    p.$('[data-shop="clear"]').click();
    same("shopping: so does Clear", [p.text("#toast"), p.store.getShopping().length], ["Removed 2 items.Undo", 0]);
    p.$("#toast button").click();
    same("shopping: with everything still ticked", p.store.getShopping().map(function (i) { return i.done; }), [true, true]);

    // ---- two phones on the same words ----
    var one = p.store.getShopping()[0], area = p.$('textarea[data-id="' + one.id + '"]');
    area.focus();
    area.value = "Oat milk ";
    area.dispatchEvent(new Event("input", { bubbles: true }));
    area.blur();
    await wait(300);
    same("shopping: spaces at the end are left out", [p.store.getShopping()[0].text, p.$('textarea[data-id="' + one.id + '"]').value], ["Oat milk", "Oat milk"]);
    p.remote({ shopping: (function (o) { o[one.id] = field({ text: "Oat milk x2", at: one.at, by: "anna" }); return o; })({}) });
    area = p.$('textarea[data-id="' + one.id + '"]');
    same("shopping: the other phone's words then show", area.value, "Oat milk x2");
    area.focus();
    area.blur();
    await wait(300);
    same("shopping: and looking at them does not undo them", p.store.getShopping()[0].text, "Oat milk x2");
    p.$('[data-close="shopping"]').click();

    p.$("#scoreboard").click();
    p.$('[data-act="edit-rewards"]').click();
    var row = p.$('.reward-edit[data-kind="personal"]:not(.add)'), reward = row.getAttribute("data-key");
    row.querySelector(".rw-title").value = "Film night ";
    row.querySelector(".rw-cost").value = "";
    row.querySelector('[data-act="reward-save"]').click();
    function shownReward() { var r = p.$('.reward-edit[data-key="' + reward + '"]'); return [r.querySelector(".rw-title").value, r.querySelector(".rw-cost").value]; }
    var cost = p.store.getRewards().filter(function (r) { return r.key === reward; })[0].cost;
    same("rewards: a saved one shows as it was saved, and an empty cost leaves the cost alone", shownReward(), ["Film night", String(cost)]);
    p.remote({ rewards: (function (o) { o[reward] = field({ kind: "personal", title: "Film and popcorn", cost: 77 }); return o; })({}) });
    same("rewards: and follows the other phone after that", shownReward(), ["Film and popcorn", "77"]);
    p.$("#rewardsSheet").hidden = true;

    // The other phone changes a job while its form is open here. Both changes are kept.
    function edit(key) { return p.store.getTemplateEdit(key) || p.store.getCustomTemplate(key); }
    var mine = p.store.getCustomTemplate(own), job = p.store.addOneoff({ title: "Hang the shelf", minutes: 30, who: "me", due: "2026-12-31" }, "me");
    p.$('.edit-btn[data-key="kitchen-reset"]').click();
    p.$("#choreNotes").value = "from here";
    p.remote({ templateEdits: { "kitchen-reset": field({ title: "Kitchen, renamed there", minutes: 40, notes: "x" }) } });
    p.$("#saveChoreBtn").click();
    same("form: a built-in job keeps what changed on both phones", [edit("kitchen-reset").title, edit("kitchen-reset").minutes, edit("kitchen-reset").notes], ["Kitchen, renamed there", 40, "from here"]);
    p.$('.edit-btn[data-key="' + own + '"]').click();
    p.$("#choreMinutes").value = "25";
    p.remote({ customTemplates: (function (o) { o[own] = field(Object.assign({}, mine, { title: "Plants, renamed there", timeOfDay: "evening" })); return o; })({}) });
    p.$("#saveChoreBtn").click();
    same("form: so does one of their own", [edit(own).title, edit(own).timeOfDay, edit(own).minutes], ["Plants, renamed there", "evening", 25]);
    p.$('[data-oneoff="' + job + '"], [data-id="' + job + '"].edit-btn, .edit-btn[data-key="' + job + '"]').click();
    p.$("#oneoffNotes").value = "from here";
    p.remote({ oneoffs: (function (o) { o[job] = field({ title: "Hang both shelves", due: "2026-12-31", who: "both", minutes: 30, notes: null, at: 1, by: "me" }); return o; })({}) });
    p.$("#saveOneoffBtn").click();
    var shelf = p.store.getOneoffs().filter(function (j) { return j.id === job; })[0];
    same("form: and a one-off job", [shelf.title, shelf.who, shelf.notes], ["Hang both shelves", "both", "from here"]);
    var before = JSON.stringify(p.store.getDoc());
    p.$('.edit-btn[data-key="' + own + '"]').click();
    p.$("#saveChoreBtn").click();
    same("form: saved with nothing changed, it changes nothing", JSON.stringify(p.store.getDoc()), before);

    held.full = true;
    p.store.setName("me", "Al");
    yes("full storage: it is said", /storage is full/.test(p.text("#toast")), p.text("#toast"));

    // ---- another window ----
    p = await open(THURSDAY);
    var theirs = JSON.parse(JSON.stringify(p.store.getDoc()));
    theirs.settings.annaName = field("Annie");
    p.win.dispatchEvent(new StorageEvent("storage", { key: "roohq.doc.v1", newValue: JSON.stringify(theirs) }));
    same("other window: its change shows here", p.all("#filterRow .chip")[2].textContent, "Annie");

    // ---- names that are not names ----
    p = await open(THURSDAY);
    p.remote({ settings: { meName: field(7), annaName: field({ a: 1 }) } });
    p.$("#settingsBtn").click();
    same("names: Settings opens whatever is saved as one", [p.$("#settingsSheet").hidden, p.$("#meName").value, p.$("#annaName").value], [false, "7", "Anna"]);
    p.$("#settingsSheet").hidden = true;
    p.remote({ overrides: { "20261228|kitchen-reset|3": { assignee: field('"><img src=x onerror=1>') } } });
    yes("people: a strange one is shown as Both", p.$('[data-k="20261228|kitchen-reset|3"] .seg.sel').textContent === "✓Both" && !p.$(".chore img"));

    // ---- connecting ----
    p = await open(THURSDAY, { kept: { "roohq.household": "bad/code/1" } });
    yes("connect: a bad saved code does not stop the page", p.all(".chore").length > 5, p.all(".chore").length);
    p.$("#settingsBtn").click();
    same("connect: it says what is wrong", [p.text("#syncLabel"), p.text("#syncStatus"), p.$("#resetBtn").hidden], ["Sync off", "A household code cannot have any of these: . # $ [ ] /", true]);
    p.$("#disconnectBtn").click();
    same("connect: once disconnected, the reset shows", [p.text("#syncLabel"), p.$("#resetBtn").hidden], ["Local", false]);
    p.$("#householdCode").value = "short";
    p.$("#connectBtn").click();
    same("connect: a short code is turned down and not kept", [p.text("#syncStatus"), held.kept["roohq.household"]], ["A household code needs at least 8 characters.", undefined]);
    same("connect: no Firebase script without a household", p.all('script[src*="gstatic"]').length, 0);
    p = await open(THURSDAY, { kept: { "roohq.household": "test-only-0000" } });
    yes("connect: the page is drawn though Firebase cannot be reached", p.all(".chore").length > 5);

    // ---- in the dashboard ----
    var told;
    p = await open(THURSDAY, { sync: { init: function (c) { told = c; c.onStatus("connected"); }, autoConnect: function () {}, connect: function () {}, disconnect: function () {}, isConfigured: function () { return true; }, status: function () { return "connected"; }, currentCode: function () { return "Kept by the dashboard"; } } });
    p.$("#settingsBtn").click();
    p.$("#connectBtn").click();
    same("dashboard: works with its own sync file", [p.text("#syncLabel"), p.text("#syncStatus"), p.all(".chore").length > 5], ["Synced", "Connected. Both phones share one live plan.", true]);

    // ---- new versions ----
    sessionStorage.clear();
    var w = fakeWorker();
    p = await open(THURSDAY, { worker: w });
    same("update: the browser's own copy of the worker is not used", w.options, { updateViaCache: "none" });
    p.touch();
    w.reg.waiting = ready(w);
    p.away(); p.back();
    same("update: on coming back, a version that is ready is switched to", w.sent, ["switch"]);
    w.change();
    await wait(400);
    same("update: and the page reloads once", p.loads, 2);

    w = fakeWorker();
    w.reg.waiting = ready(w);
    sessionStorage.clear();
    p = await open(THURSDAY, { worker: w });
    same("update: just after opening it switches too", w.sent, ["switch"]);
    p.touch();
    w.change();
    await wait(300);
    same("update: not once the page has been touched", p.loads, 1);
    p.$("#addChoreBtn").click();
    p.away(); p.back();
    await wait(300);
    same("update: nor with a form open", p.loads, 1);
    p.$("#choreSheet .text-btn").click();
    p.away(); p.back();
    await wait(400);
    same("update: but at the next quiet moment", p.loads, 2);

    w = fakeWorker();
    sessionStorage.setItem("roohq.ui.reloadedAt", THURSDAY.getTime() - 1000);
    p = await open(THURSDAY, { worker: w });
    w.change();
    await wait(300);
    same("update: never twice in a minute", p.loads, 1);
    p.away(); p.back();
    var soon = w.updates;
    held.now += 3700000;
    p.away(); p.back(); p.away(); p.back();
    same("update: looked for on coming back, at most hourly", [soon, w.updates], [0, 1]);

    w = fakeWorker();
    w.controller = null;
    sessionStorage.clear();
    p = await open(THURSDAY, { worker: w });
    w.change();
    await wait(300);
    same("update: the very first install does not reload", p.loads, 1);
  }

  var forms = [], notRun = "";
  try {
    await run();
  } catch (e) { results.push({ name: "the page", pass: false, detail: String(e && e.stack) }); }
  try {
    var frame = document.createElement("iframe");
    frame.src = "/tests.html";
    var done = new Promise(function (r) { frame.onload = r; });
    document.body.appendChild(frame);
    await done;
    forms = frame.contentWindow.__rooTests.results;
    notRun = frame.contentWindow.__rooTests.notRun;
  } catch (e) { forms = [{ name: "tests.html", pass: false, detail: String(e) }]; }
  fetch("/results", { method: "POST", body: JSON.stringify({ page: results, forms: forms, notRun: notRun }) });
})();
