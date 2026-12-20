/*
 * tests.js — Life HQ
 * Runs in the browser (open tests.html). Two groups:
 *   1) Logic — week generation, owners, the locked mow, "alternate" resolution, seasonal hide.
 *   2) Sync  — a TWO-DEVICE SIMULATION of the merge engine: two phones + a shared "cloud",
 *      exercising simple propagation, concurrent edits, same-field conflicts, offline edits,
 *      and settings/office-day sync. This is what gives confidence the live sync is correct
 *      without needing a real Firebase project.
 *   3) Form  — the real "Edit chore" form, run on its own page and its own made-up plan.
 */
(function () {
  "use strict";
  var Logic = RooHQ.Logic, Merge = RooHQ.Merge, Seed = RooHQ.Seed;

  var results = [];
  function assert(name, cond, detail) { results.push({ name: name, pass: !!cond, detail: detail || "" }); }
  function eq(name, a, b) { assert(name, a === b, "got " + JSON.stringify(a) + ", expected " + JSON.stringify(b)); }

  // ---- doc helpers (mirror Store's shape) ----
  function makeDoc() {
    return {
      settings: { meName: { v: "Me", ts: 0 }, annaName: { v: "Anna", ts: 0 }, mowingInSeason: { v: true, ts: 0 } },
      overrides: {}, officeDays: {}, customTemplates: {}
    };
  }
  function setAssignee(doc, id, v, ts) { (doc.overrides[id] = doc.overrides[id] || {}).assignee = { v: v, ts: ts }; }
  function setDone(doc, id, v, by, ts) { (doc.overrides[id] = doc.overrides[id] || {}).done = { v: v, by: by, at: ts, ts: ts }; }

  // Apply an RTDB-style update map { "a/b/c": field } to a plain doc (our fake "cloud").
  function applyUpdate(doc, map) {
    Object.keys(map).forEach(function (path) {
      var parts = path.split("/");
      var node = doc;
      for (var i = 0; i < parts.length - 1; i++) { node = node[parts[i]] = node[parts[i]] || {}; }
      node[parts[parts.length - 1]] = map[path];
    });
  }
  // One device <-> cloud exchange: pull newer from cloud, push our newer up.
  function syncRound(device, cloud) {
    Merge.mergeDocInto(device, cloud);
    applyUpdate(cloud, Merge.newerFields(device, cloud));
  }
  function converge(a, b, cloud) { for (var i = 0; i < 3; i++) { syncRound(a, cloud); syncRound(b, cloud); } }

  // ============ Logic (cadence engine) ============
  var monday = Logic.mondayStart(new Date(2024, 0, 1)); // 2024-01-01 is a Monday
  eq("known Monday has dayIndex 0", Logic.dayIndexOf(monday), 0);

  // Test with synthetic templates passed as customTemplates, filtered by their unique keys
  // so these tests don't depend on the actual seed content.
  function genKeys(mon, tpls) {
    var keys = tpls.map(function (t) { return t.key; });
    return Logic.generateWeek(mon, tpls).filter(function (c) { return keys.indexOf(c.templateKey) >= 0; });
  }
  function countKey(mon, tpls, key) {
    return genKeys(mon, tpls).filter(function (c) { return c.templateKey === key; }).length;
  }

  var T = [
    { key: "t-daily",  title: "Daily",  category: "cleaning", cadence: "daily",       dayIndex: 0, timeOfDay: "anytime", defaultAssignee: "both" },
    { key: "t-weekly", title: "Weekly", category: "cleaning", cadence: "weekly",      dayIndex: 2, timeOfDay: "anytime", defaultAssignee: "anna" },
    { key: "t-edge",   title: "Edge",   category: "garden",   cadence: "fortnightly", dayIndex: 5, timeOfDay: "anytime", defaultAssignee: "anna", slot: 0, locked: true, seasonal: true, swappable: false }
  ];

  eq("daily template -> 7 instances", countKey(monday, T, "t-daily"), 7);
  var wk = genKeys(monday, T).filter(function (c) { return c.templateKey === "t-weekly"; });
  eq("weekly template -> 1 instance", wk.length, 1);
  eq("weekly lands on its day (Wed)", wk[0].dayIndex, 2);
  eq("weekly owner = anna", wk[0].assignee, "anna");

  // fortnightly: appears in exactly one of two consecutive weeks
  var fortThis = countKey(monday, T, "t-edge");
  var fortNext = countKey(Logic.addWeeks(monday, 1), T, "t-edge");
  eq("fortnightly appears once across two weeks", fortThis + fortNext, 1);

  // monthly: once in any 4 consecutive weeks
  var monthlyTpl = [{ key: "t-monthly", title: "M", category: "cleaning", cadence: "monthly", dayIndex: 3, timeOfDay: "anytime", defaultAssignee: "both", slot: 2 }];
  var mHits = 0;
  for (var mi = 0; mi < 4; mi++) { mHits += countKey(Logic.addWeeks(monday, mi), monthlyTpl, "t-monthly"); }
  eq("monthly appears once in 4 weeks", mHits, 1);

  // quarterly: once in any 13 consecutive weeks
  var qTpl = [{ key: "t-q", title: "Q", category: "garden", cadence: "quarterly", dayIndex: 5, timeOfDay: "anytime", defaultAssignee: "both", slot: 7 }];
  var qHits = 0;
  for (var qi = 0; qi < 13; qi++) { qHits += countKey(Logic.addWeeks(monday, qi), qTpl, "t-q"); }
  eq("quarterly appears once in 13 weeks", qHits, 1);

  // locked + seasonal behaviour on the fortnightly edge task
  var edge = null;
  for (var ek = 0; ek < 2 && !edge; ek++) {
    var arr = genKeys(Logic.addWeeks(monday, ek), T).filter(function (c) { return c.templateKey === "t-edge"; });
    if (arr.length) edge = arr[0];
  }
  assert("edge instance exists in one of two weeks", !!edge);
  assert("edge is locked", edge && edge.locked === true);
  assert("canSwap(edge) is false", edge && Logic.canSwap(edge) === false);
  assert("edge hidden out of season", edge && Logic.isHiddenSeasonal(edge, false) === true);
  assert("edge shown in season", edge && Logic.isHiddenSeasonal(edge, true) === false);

  // alternate resolution
  eq("alt parity0 day0 -> me", Logic.resolveAssignee("alternate", 0, 0), "me");
  eq("alt parity0 day1 -> anna", Logic.resolveAssignee("alternate", 1, 0), "anna");
  eq("alt parity1 day0 -> anna (flips)", Logic.resolveAssignee("alternate", 0, 1), "anna");

  // seed sanity: exactly one locked task, and it's Anna + garden + seasonal
  var lockedSeen = {};
  for (var sw = 0; sw < 4; sw++) {
    Logic.generateWeek(Logic.addWeeks(monday, sw)).forEach(function (c) {
      if (c.locked) lockedSeen[c.templateKey] = { assignee: c.assignee, category: c.category, seasonal: c.seasonal };
    });
  }
  var lockedKeys = Object.keys(lockedSeen);
  eq("seed has exactly one locked task", lockedKeys.length, 1);
  assert("locked task is anna + garden + seasonal",
    lockedKeys.length === 1 &&
    lockedSeen[lockedKeys[0]].assignee === "anna" &&
    lockedSeen[lockedKeys[0]].category === "garden" &&
    lockedSeen[lockedKeys[0]].seasonal === true);
  assert("no generated seed instance is 'alternate' raw",
    !Logic.generateWeek(monday).some(function (c) { return c.assignee === "alternate"; }));

  // rotation: a template with a rotation array varies owner across weeks
  (function () {
    var rotTpl = [{ key: "t-rot", title: "R", category: "cleaning", cadence: "weekly", dayIndex: 0, timeOfDay: "anytime", defaultAssignee: "me", rotation: ["me", "anna", "me", "anna"] }];
    var seen = [];
    for (var w = 0; w < 4; w++) {
      var g = Logic.generateWeek(Logic.addWeeks(monday, w), rotTpl).filter(function (c) { return c.templateKey === "t-rot"; });
      if (g.length) seen.push(g[0].assignee);
    }
    assert("rotation shows both owners across 4 weeks", seen.indexOf("me") >= 0 && seen.indexOf("anna") >= 0);
    assert("rotation owners are concrete", seen.every(function (v) { return v === "me" || v === "anna"; }));
  })();

  // edit/remove built-ins: generateWeek honours a supplied (edited) base template list
  (function () {
    var base = [
      { key: "b-keep", title: "Keep", category: "cleaning", cadence: "daily", dayIndex: 0, timeOfDay: "anytime", defaultAssignee: "me" },
      { key: "b-edited", title: "Edited title", category: "cleaning", cadence: "weekly", dayIndex: 3, timeOfDay: "anytime", defaultAssignee: "anna" }
      // a removed chore is simply absent from the base list
    ];
    var g = Logic.generateWeek(monday, null, base);
    var keys = g.map(function (c) { return c.templateKey; });
    assert("edited base: provided templates generate", keys.indexOf("b-keep") >= 0 && keys.indexOf("b-edited") >= 0);
    assert("edited base: seed templates excluded when base supplied", keys.indexOf("make-bed") < 0);
    var ed = g.filter(function (c) { return c.templateKey === "b-edited"; })[0];
    eq("edited base: new title used", ed.title, "Edited title");
    eq("edited base: new day used", ed.dayIndex, 3);
  })();

  // ============ Sync (two-device simulation) ============
  var ID = "20240101|tue-ensuite|1";

  // 1) simple propagation
  (function () {
    var a = makeDoc(), b = makeDoc(), cloud = {};
    setAssignee(a, ID, "anna", 100);
    converge(a, b, cloud);
    eq("propagate: B sees A's swap", b.overrides[ID].assignee.v, "anna");
    eq("propagate: cloud holds it", cloud.overrides[ID].assignee.v, "anna");
  })();

  // 2) concurrent edits to DIFFERENT fields both survive
  (function () {
    var a = makeDoc(), b = makeDoc(), cloud = {};
    setAssignee(a, ID, "anna", 100);   // A swaps owner
    setDone(b, ID, true, "anna", 101); // B ticks done
    converge(a, b, cloud);
    assert("concurrent: A has owner=anna", a.overrides[ID].assignee.v === "anna");
    assert("concurrent: A has done=true", a.overrides[ID].done.v === true);
    assert("concurrent: B has owner=anna", b.overrides[ID].assignee.v === "anna");
    assert("concurrent: B has done=true", b.overrides[ID].done.v === true);
  })();

  // 3) SAME-field conflict → higher timestamp wins, both converge
  (function () {
    var a = makeDoc(), b = makeDoc(), cloud = {};
    setAssignee(a, ID, "anna", 200);
    setAssignee(b, ID, "both", 201); // later
    converge(a, b, cloud);
    eq("conflict: A → both (newer)", a.overrides[ID].assignee.v, "both");
    eq("conflict: B → both", b.overrides[ID].assignee.v, "both");
    eq("conflict: cloud → both", cloud.overrides[ID].assignee.v, "both");
  })();

  // 4) offline edit reconciles on reconnect
  (function () {
    var a = makeDoc(), b = makeDoc(), cloud = {};
    setAssignee(b, ID, "anna", 100);
    converge(a, b, cloud);             // cloud + A now "anna"
    setAssignee(a, ID, "me", 300);     // A edits while "offline"
    converge(a, b, cloud);             // reconnect
    eq("offline: A's later edit wins", a.overrides[ID].assignee.v, "me");
    eq("offline: B receives it", b.overrides[ID].assignee.v, "me");
  })();

  // 5) settings + office day sync
  (function () {
    var a = makeDoc(), b = makeDoc(), cloud = {};
    a.settings.mowingInSeason = { v: false, ts: 500 };
    a.settings.meName = { v: "Wilco", ts: 500 };
    a.officeDays["20240103"] = { v: true, ts: 500 };
    converge(a, b, cloud);
    eq("settings: B sees season off", b.settings.mowingInSeason.v, false);
    eq("settings: B sees renamed Me", b.settings.meName.v, "Wilco");
    eq("office: B sees the office day", b.officeDays["20240103"].v, true);
  })();

  // 6) untouched default settings are NOT pushed (won't clobber a partner's edit)
  (function () {
    var a = makeDoc(), b = makeDoc(), cloud = {};
    b.settings.annaName = { v: "Anna B", ts: 700 }; // B renamed Anna
    converge(a, b, cloud);
    eq("no-clobber: A's default doesn't overwrite B", a.settings.annaName.v, "Anna B");
  })();

  // 7) custom chore: add on A syncs to B; delete on B syncs back to A
  (function () {
    var a = makeDoc(), b = makeDoc(), cloud = {};
    a.customTemplates["custom-1"] = {
      v: { title: "Water the plants", category: "garden", schedule: "daily", timeOfDay: "morning", defaultAssignee: "me" },
      ts: 600
    };
    converge(a, b, cloud);
    eq("custom: B receives the new chore", b.customTemplates["custom-1"].v.title, "Water the plants");

    b.customTemplates["custom-1"] = { v: null, ts: 700 }; // delete (tombstone)
    converge(a, b, cloud);
    eq("custom: A sees the deletion", a.customTemplates["custom-1"].v, null);
  })();

  // 8) a custom 'daily' template generates 7 instances in a week
  (function () {
    var custom = [{ key: "custom-x", title: "Feed the fish", category: "kitchen", schedule: "daily", timeOfDay: "morning", defaultAssignee: "both", locked: false, swappable: true }];
    var g = Logic.generateWeek(monday, custom).filter(function (c) { return c.templateKey === "custom-x"; });
    eq("custom daily chore appears 7×", g.length, 7);
    assert("custom chore is swappable", Logic.canSwap(g[0]));
  })();

  // ============ Game layer ============
  var Game = RooHQ.Game;
  function same(name, a, b) { eq(name, JSON.stringify(a), JSON.stringify(b)); }

  // points = max(1, round(minutes / 5))
  // The start date: checked first, then moved out of the way so the sums below can use any week.
  (function () {
    var tick = { v: true, by: "me", pts: 7, owner: "me" };
    var ov = { "20261214|walk|3": { done: tick }, "20261221|walk|0": { done: tick } };
    var week = function (mon) { return [0, 1, 2, 3, 4, 5, 6].map(function (d) { return { instanceID: Logic.stamp(mon) + "|walk|" + d, dayIndex: d, core: true }; }); };
    var mine = function () { return "me"; }, yes = function () { return true; }, no = function () { return false; };
    eq("start: the game begins on a Monday", Logic.dayIndexOf(Logic.dateFromStamp(Seed.START)), 0);
    same("start: ticks before it score nothing", [Game.tally(ov, { prefix: "20261214" }).team, Game.tally(ov, { prefix: "20261221" }).team, Game.tally(ov, {}).me], [0, 7, 7]);
    eq("start: no streak the day before", Game.streak("me", new Date(2026, 11, 20), week, mine, yes, 60), 0);
    eq("start: first day done is a streak of 1", Game.streak("me", new Date(2026, 11, 21), week, mine, yes, 60), 1);
    eq("start: first day not done yet is 0", Game.streak("me", new Date(2026, 11, 21), week, mine, no, 60), 0);
    eq("start: the third day can reach 3", Game.streak("me", new Date(2026, 11, 23), week, mine, yes, 60), 3);
  })();
  Seed.START = "20000101";
  eq("points: 30 min -> 6", Game.points(30), 6);
  eq("points: 5 min -> 1", Game.points(5), 1);
  eq("points: 2 min -> 1 (minimum)", Game.points(2), 1);
  eq("points: 12 min -> 2", Game.points(12), 2);
  eq("points: 13 min -> 3", Game.points(13), 3);
  eq("points: 150 min -> 30", Game.points(150), 30);
  eq("points: missing minutes -> default 10 -> 2", Game.points(undefined), 2);

  // credit rules
  same("credit: ticker gets the points", Game.creditFor({ v: true, by: "anna" }, "me"), ["anna"]);
  same("credit: 'both' chore credits both", Game.creditFor({ v: true, by: "me" }, "both"), ["me", "anna"]);
  same("credit: missing by -> assignee", Game.creditFor({ v: true }, "anna"), ["anna"]);
  same("credit: stored owner wins over lookup", Game.creditFor({ v: true, owner: "both" }, "me"), ["me", "anna"]);
  same("credit: not done -> nobody", Game.creditFor({ v: false, by: "me" }, "me"), []);

  (function () {
    var ov = {
      "20261116|a|0": { done: { v: true, by: "me", pts: 6, ts: 1 } },
      "20261116|b|0": { done: { v: true, by: "anna", pts: 3, owner: "both", ts: 1 } },
      "20261116|c|1": { done: { v: true, ts: 1 } },                    // old data: no by, no pts
      "20261116|d|1": { done: { v: false, by: null, ts: 2 } },         // unticked: no credit
      "20261109|e|2": { done: { v: true, by: "anna", pts: 4, ts: 1 } }  // previous week
    };
    var opts = { prefix: "20261116", ptsOf: function () { return 2; }, assigneeOf: function () { return "anna"; } };
    var t = Game.tally(ov, opts);
    eq("tally week: Alex = 6 + 3", t.me, 9);
    eq("tally week: Anna = 3 + 2 (old data credits assignee)", t.anna, 5);
    eq("tally week: team counts 'both' once", t.team, 11);
    opts.prefix = null;
    var life = Game.tally(ov, opts);
    eq("tally lifetime includes other weeks", life.anna, 9);
  })();

  // levels
  eq("level: 0 pts -> 1", Game.level(0).level, 1);
  eq("level: 249 pts -> 1", Game.level(249).level, 1);
  eq("level: 250 pts -> 2", Game.level(250).level, 2);
  eq("level: 300 pts -> 50 into level 2", Game.level(300).into, 50);
  eq("level: 300 pts -> 20% to level 3", Game.level(300).pct, 20);

  // streaks — synthetic weeks: each day Alex has one core chore and a shared 'both' core chore,
  // plus a bonus chore. Sunday 15 Nov 2026 has no core chores at all.
  (function () {
    function weekFn(mon) {
      var st = Logic.stamp(mon), out = [];
      for (var di = 0; di < 7; di++) {
        var noCore = st === "20261109" && di === 6;
        if (!noCore) {
          out.push({ instanceID: st + "|core-me|" + di, dayIndex: di, core: true, assignee: "me" });
          out.push({ instanceID: st + "|core-both|" + di, dayIndex: di, core: true, assignee: "both" });
        }
        out.push({ instanceID: st + "|bonus|" + di, dayIndex: di, core: false, assignee: "me" });
      }
      return out;
    }
    function asg(c) { return c.assignee; }
    var done = {};
    function isDone(id) { return !!done[id]; }
    function tick(st, di) { done[st + "|core-me|" + di] = true; done[st + "|core-both|" + di] = true; }
    var today = new Date(2026, 10, 18); // Wednesday
    tick("20261116", 1); tick("20261116", 0);   // Tue 17, Mon 16
    tick("20261109", 5);                        // Sat 14 (Sun 15 has no core chores)
    eq("streak: today incomplete does not break it", Game.streak("me", today, weekFn, asg, isDone, 60), 4);
    tick("20261116", 2);
    eq("streak: today complete extends it", Game.streak("me", today, weekFn, asg, isDone, 60), 5);
    eq("streak: only 'both' chores count for Anna", Game.streak("anna", today, weekFn, asg, isDone, 60), 5);
    delete done["20261116|core-me|0"];          // Mon 16: Alex's own chore not done
    eq("streak: a missed core chore breaks it", Game.streak("me", today, weekFn, asg, isDone, 60), 2);
    eq("streak: Alex's miss doesn't break Anna's", Game.streak("anna", today, weekFn, asg, isDone, 60), 5);
    assert("streak: day with no core chores is kept", Game.dayKept(weekFn(new Date(2026, 10, 9)).filter(function (c) { return c.dayIndex === 6; }), "me", asg, isDone));
    eq("streak: capped at 60 days of lookback", Game.streak("me", today, weekFn, asg, function () { return true; }, 60), 61);
  })();

  // team target: core points, 'both' counted once, bonus excluded
  eq("team target", Game.teamTarget([
    { core: true, minutes: 30, assignee: "me" },
    { core: true, minutes: 5, assignee: "anna" },
    { core: true, minutes: 60, assignee: "both" },
    { core: false, minutes: 30, assignee: "me" }
  ]), 19);
  assert("team target for a real seed week is positive", Game.teamTarget(Logic.generateWeek(new Date(2026, 10, 16))) > 0);

  // bins: Monday collections, black -> blue -> orange
  eq("bin 16 Nov 2026 is black", Logic.binFor(new Date(2026, 10, 16)).key, "black");
  eq("bin 23 Nov 2026 is blue", Logic.binFor(new Date(2026, 10, 23)).key, "blue");
  eq("bin 30 Nov 2026 is orange", Logic.binFor(new Date(2026, 10, 30)).key, "orange");
  eq("bin 7 Dec 2026 is black again", Logic.binFor(new Date(2026, 11, 7)).key, "black");
  eq("bin before the reference wraps (9 Nov 2026 is orange)", Logic.binFor(new Date(2026, 10, 9)).key, "orange");
  eq("bin title on Sunday names Monday's bin", Logic.binTitle(new Date(2026, 10, 15)), "Put the black bin out (general waste)");
  (function () {
    var bin = Logic.generateWeek(new Date(2026, 10, 16)).filter(function (c) { return c.templateKey === "bin-out"; });
    eq("bin chore: once a week", bin.length, 1);
    eq("bin chore: Sunday", bin[0] && bin[0].dayIndex, 6);
    eq("bin chore: 19:00", bin[0] && bin[0].time, "19:00");
    eq("bin chore: Anna", bin[0] && bin[0].assignee, "anna");
    assert("bin chore: core", bin[0] && bin[0].core === true);
    eq("bin chore: title for 23 Nov collection", bin[0] && bin[0].title, "Put the blue bin out (cardboard and paper)");
  })();

  // days field
  (function () {
    var tpls = [
      { key: "t-days", title: "Mon-Thu", category: "dog", cadence: "daily", days: [0, 1, 2, 3], dayIndex: 0, timeOfDay: "morning", defaultAssignee: "me" },
      { key: "t-days2", title: "Tue+Fri", category: "dog", cadence: "weekly", days: [4, 1], dayIndex: 0, timeOfDay: "anytime", defaultAssignee: "me" },
      { key: "t-bad", title: "Bad days", category: "dog", cadence: "daily", days: [9], dayIndex: 0, timeOfDay: "anytime", defaultAssignee: "me" },
      { key: "t-none", title: "Cleared days", category: "dog", cadence: "daily", days: "none", dayIndex: 0, timeOfDay: "anytime", defaultAssignee: "me" }
    ];
    var g = genKeys(monday, tpls);
    same("days: Mon-Thu only", g.filter(function (c) { return c.templateKey === "t-days"; }).map(function (c) { return c.dayIndex; }), [0, 1, 2, 3]);
    same("days: weekly with two days", g.filter(function (c) { return c.templateKey === "t-days2"; }).map(function (c) { return c.dayIndex; }).sort(), [1, 4]);
    eq("days: invalid list falls back to the cadence", countKey(monday, tpls, "t-bad"), 7);
    eq("days: 'none' means the cadence default", countKey(monday, tpls, "t-none"), 7);
    same("days: Firebase object form accepted", Logic.validDays({ 0: 6, 1: 5 }), [5, 6]);
    eq("days: instance id stays stamp|key|dayIndex", g.filter(function (c) { return c.templateKey === "t-days"; })[2].instanceID, "20240101|t-days|2");
    var fort = [{ key: "t-fd", title: "F", category: "dog", cadence: "fortnightly", days: [0, 3], slot: 0, defaultAssignee: "me" }];
    eq("days: fortnightly with days appears in one of two weeks", countKey(monday, fort, "t-fd") + countKey(Logic.addWeeks(monday, 1), fort, "t-fd"), 2);
  })();

  // startsOn
  (function () {
    var tpls = [{ key: "t-start", title: "S", category: "gym", cadence: "daily", days: [0, 2, 4], defaultAssignee: "me", startsOn: "20240103" }];
    same("startsOn: nothing before the start date", genKeys(monday, tpls).map(function (c) { return c.dayIndex; }), [2, 4]);
    // Alex's own gym sessions moved to Alex HQ. Old ticks keep their points.
    var gymDays = Logic.generateWeek(new Date(2026, 11, 21)).filter(function (c) { return c.category === "gym"; });
    assert("gym: none of Alex's own sessions are in the shared plan", gymDays.length > 0 && gymDays.every(function (c) { return c.assignee !== "me"; }));
    eq("gym: old ticks on Alex's home gym keep their minutes", Seed.RETIRED_MINUTES["gym-alex-home"], 30);
  })();

  // byDay: one weekday can have its own time. It is still the same chore with the same card ids.
  (function () {
    var tpls = [
      { key: "t-byday", title: "By day", category: "gym", cadence: "daily", days: [0, 2, 4], time: "05:30", timeOfDay: "morning", defaultAssignee: "me",
        byDay: { 4: { time: "12:30", timeOfDay: "midday" }, 5: { time: "09:00" } } },
      { key: "t-byday-bad", title: "Bad per-day time", category: "gym", cadence: "weekly", dayIndex: 4, time: "07:00", timeOfDay: "morning", defaultAssignee: "me",
        byDay: { 4: { time: "25:99" } } },
      { key: "t-byday-untimed", title: "No general time", category: "gym", cadence: "weekly", dayIndex: 4, timeOfDay: "morning", defaultAssignee: "me",
        byDay: { 4: { time: "12:30" } } }
    ];
    var g = genKeys(monday, tpls);
    function of(key) { return g.filter(function (c) { return c.templateKey === key; }); }
    same("byDay: only its own day gets the per-day time",
      of("t-byday").map(function (c) { return c.dayIndex + "@" + c.time + " " + c.timeOfDay; }), ["0@05:30 morning", "2@05:30 morning", "4@12:30 midday"]);
    same("byDay: card ids stay stamp|key|dayIndex",
      of("t-byday").map(function (c) { return c.instanceID; }), ["20240101|t-byday|0", "20240101|t-byday|2", "20240101|t-byday|4"]);
    eq("byDay: an invalid per-day time falls back to the chore's time", of("t-byday-bad")[0] && of("t-byday-bad")[0].time, "07:00");
    same("byDay: works without a general time, and keeps the chore's time of day",
      of("t-byday-untimed").map(function (c) { return c.time + " " + c.timeOfDay; }), ["12:30 morning"]);
  })();

  // Has Roo been fed: one breakfast and one dinner card a day, with who ticked it and when.
  (function () {
    var wk = Logic.generateWeek(new Date(2026, 11, 21));
    function on(d) { return wk.filter(function (c) { return c.dayIndex === d; }); }
    var none = function () { return { done: false }; };
    same("fed: every day has one breakfast and one dinner to tick",
      [0, 1, 2, 3, 4, 5, 6].map(function (d) { return Logic.mealStatus(on(d), none, "00:00").map(function (m) { return m.meal + "@" + m.due; }).join(); }),
      ["breakfast@null,dinner@18:15", "breakfast@null,dinner@17:30", "breakfast@null,dinner@18:15", "breakfast@null,dinner@17:30",
       "breakfast@null,dinner@17:30", "breakfast@null,dinner@17:00", "breakfast@null,dinner@17:00"]);
    same("fed: breakfast has no set time, so it is late from midday",
      ["11:59", "12:00"].map(function (n) { return Logic.mealStatus(on(0), none, n)[0].late; }), [false, true]);
    same("order: feeding Roo comes first every day, ahead of the timed jobs",
      [0, 1, 2, 3, 4, 5, 6].map(function (d) { return on(d)[0].meal; }),
      ["breakfast", "breakfast", "breakfast", "breakfast", "breakfast", "breakfast", "breakfast"]);
    var bId = "20261221|roo-am-mon-thu|0";
    var st = Logic.mealStatus(on(0), function (id) { return id === bId ? { done: true, by: "anna", at: 5 } : { done: false }; }, "18:45");
    same("fed: a ticked meal says who and when, and is never late", [st[0].done, st[0].by, st[0].at, st[0].late], [true, "anna", 5, false]);
    same("fed: an unticked meal is late half an hour after it was due",
      ["18:44", "18:45"].map(function (n) { return Logic.mealStatus(on(0), none, n)[1].late; }), [false, true]);
    var office = Logic.applyOfficeDays(wk, new Date(2026, 11, 21), function (ymd) { return ymd === "20261222"; }, function () { return false; });
    eq("fed: still one dinner on an office day, now Alex's",
      office.filter(function (c) { return c.dayIndex === 1 && c.meal === "dinner"; }).map(function (c) { return c.assignee; }).join(), "me");
    var Store = RooHQ.Store, edits = Store.getDoc().templateEdits, prev = edits["roo-dinner-fri"];
    edits["roo-dinner-fri"] = { v: { title: "Feed her", time: "18:00" }, ts: 1 };
    var fri = Logic.generateWeek(new Date(2026, 11, 21), [], Store.effectiveBaseTemplates()).filter(function (c) { return c.dayIndex === 4; });
    if (prev) edits["roo-dinner-fri"] = prev; else delete edits["roo-dinner-fri"];
    var friCard = wk.filter(function (c) { return c.templateKey === "roo-am-fri"; })[0];
    var sat = on(5).concat([friCard]), satId = "20261221|roo-breakfast-weekend|5";
    var moved = Logic.mealStatus(sat, function (id) { return { done: id === satId, by: "anna" }; }, "12:00");
    same("fed: two breakfast cards on one day give one answer, fed if either is ticked", [moved.length, moved[0].done, moved[0].by, moved[0].late], [2, true, "anna", false]);
    same("fed: a day whose breakfast card was moved away says so",
      Logic.mealStatus(on(4).filter(function (c) { return c !== friCard; }), none, "12:00").map(function (m) { return m.meal + ":" + m.missing; }), ["breakfast:true", "dinner:false"]);
    eq("fed: a dinner card renamed in the app still counts as dinner", Logic.mealStatus(fri, none, "00:00")[1].due, "18:00");
  })();

  // The shopping list: adding, buying, changing and removing, then two phones at once.
  (function () {
    var S = RooHQ.Store, d = S.getDoc(), saved = d.shopping, savedBought = d.bought;
    d.shopping = {}; d.bought = {};
    function show() { return S.getShopping().map(function (i) { return (i.done ? "x " : "") + i.text; }); }
    var milk = S.addShopping("  Milk ", "me"), eggs = S.addShopping("Eggs", "anna"), bread = S.addShopping("Bread", "me");
    same("shopping: items stay in the order they were added", show(), ["Milk", "Eggs", "Bread"]);
    same("shopping: the same item is not added twice", [S.addShopping("milk", "anna").was, S.getShopping().length], ["there", 3]);
    same("shopping: empty items are not added", [S.addShopping("   ", "me"), S.addShopping(null, "me")], [null, null]);
    S.setShoppingDone(milk.id, true, "anna");
    same("shopping: a bought item moves below the rest and says who bought it", [show(), S.getShopping()[2].doneBy], [["Eggs", "Bread", "x Milk"], "anna"]);
    same("shopping: adding something bought before puts it back at the end", [S.addShopping("Milk", "me").was, show()], ["bought", ["Eggs", "Bread", "Milk"]]);
    S.renameShopping(eggs.id, "Eggs x 12"); S.renameShopping(bread.id, "  ");
    same("shopping: items can be changed, and clearing the words removes one", show(), ["Eggs x 12", "Milk"]);
    eq("shopping: long text is cut", S.addShopping(new Array(200).join("a"), "me").text.length, 120);
    d.shopping.bad = { v: { text: 5 }, ts: 1 }; d.shopping.worse = { v: "x", ts: 1 }; d.shopping.none = { ts: 1 };
    eq("shopping: odd saved values do not break the list", S.getShopping().length, 4);
    d.shopping[eggs.id].ts = Date.now() + 600000;
    var ahead = d.shopping[eggs.id].ts; S.renameShopping(eggs.id, "Eggs x 6");
    assert("shopping: an edit wins over a phone whose clock is ahead", d.shopping[eggs.id].ts > ahead);
    S.setShoppingDone(eggs.id, true, "me");
    milk = S.getShopping().filter(function (i) { return i.text === "Milk"; })[0];
    S.setShoppingDone(milk.id, true, "me"); S.setShoppingDone(milk.id, false, "anna");
    same("shopping: unticking puts an item back in its place", [show().indexOf("Milk"), show().indexOf("x Eggs x 6"), show().length], [1, 3, 4]);
    milk = S.getShopping()[1];
    eq("shopping: removing several at once", S.removeShopping([eggs.id, milk.id, "gone"]), 2);
    d.shopping = saved; d.bought = savedBought;
    S.save();

    var a, b, cloud, item = function (text) { return { text: text, at: 1, by: "me" }; };
    function both(milk) { a = makeDoc(); b = makeDoc(); cloud = {}; a.shopping = { one: { v: item("Milk"), ts: 10 } }; if (milk) a.bought = { one: { v: { by: "me", at: 11 }, ts: 11 } }; meet(); }
    function meet() { syncRound(a, cloud); syncRound(b, cloud); syncRound(a, cloud); syncRound(b, cloud); }
    function sees(doc) { d.shopping = doc.shopping; d.bought = doc.bought || {}; var out = show(); d.shopping = saved; d.bought = savedBought; return out; }
    // Runs a change on one of the two phones, as the app does.
    function on(doc, fn) { d.shopping = doc.shopping; d.bought = doc.bought || (doc.bought = {}); fn(); d.shopping = saved; d.bought = savedBought; }
    both(); a.shopping.three = { v: item("Jam"), ts: 12 }; b.shopping.two = { v: item("Eggs"), ts: 12 }; meet();
    same("shopping: things added on two phones at once are both kept", [sees(a), sees(b)], [["Milk", "Jam", "Eggs"], ["Milk", "Jam", "Eggs"]]);
    both(); on(a, function () { S.setShoppingDone("one", true, "me"); }); on(b, function () { S.renameShopping("one", "Milk 2L"); }); meet();
    same("shopping: a tick and an edit at the same time both land", [sees(a), sees(b)], [["x Milk 2L"], ["x Milk 2L"]]);
    both(true); on(a, function () { S.addShopping("milk", "me"); }); on(b, function () { S.removeShopping(["one"]); }); meet();
    same("shopping: clearing on one phone keeps what the other just put back", [sees(a), sees(b)], [["milk"], ["milk"]]);
    both(true); on(a, function () { S.setShoppingDone("one", false, "me"); }); on(b, function () { S.removeShopping(["one"]); }); meet();
    same("shopping: the same when it was put back by unticking", [sees(a), sees(b)], [["Milk"], ["Milk"]]);
    both(); on(b, function () { S.removeShopping(["one"]); }); on(a, function () { S.setShoppingDone("one", true, "me"); }); meet();
    same("shopping: a late tick does not bring back a removed item", [sees(a), sees(b)], [[], []]);
    S.save();
    both(); var tick = Merge.mergeDocInto(b, { bought: { one: { v: { by: "me", at: 1 }, ts: 30 } } })[0], tidy = Merge.mergeDocInto(b, { shopping: { one: { ts: 31 } } })[0];
    same("shopping: the other phone hears what was bought, and tidying up is not news", [tick.kind, tick.title, tick.by, tidy.kind], ["shopBought", "Milk", "me", "shopClear"]);
    var news = Merge.mergeDocInto(makeDoc(), { shopping: { x: { v: item("Jam"), ts: 1 } } });
    same("shopping: the other phone hears what was added", [news[0].kind, news[0].title], ["shopAdd", "Jam"]);
  })();

  // ids: each chore has its own key, a retired key is never reused, and no two cards in a week share an id
  // (ticks and swaps are saved by card id, so a clash would tick two cards at once)
  (function () {
    var seen = {}, dupes = [];
    Seed.TEMPLATES.forEach(function (t) { if (seen[t.key]) dupes.push(t.key); seen[t.key] = true; });
    same("seed: every chore key is unique", dupes, []);
    same("seed: no chore reuses a retired key",
      Seed.TEMPLATES.filter(function (t) { return Seed.RETIRED_MINUTES[t.key] !== undefined; }).map(function (t) { return t.key; }), []);
    var clashes = [];
    for (var w = 0; w < 13; w++) {
      var ids = {};
      Logic.generateWeek(Logic.addWeeks(new Date(2026, 10, 16), w)).forEach(function (c) { if (ids[c.instanceID]) clashes.push(c.instanceID); ids[c.instanceID] = true; });
    }
    same("week: every card id is unique, over 13 weeks", clashes, []);
  })();

  // time ordering: timed chores first by time, then the existing order
  (function () {
    var tpls = [
      { key: "o-a", title: "A untimed morning", category: "cleaning", cadence: "weekly", dayIndex: 0, timeOfDay: "morning", defaultAssignee: "me" },
      { key: "o-b", title: "B at 18:00", category: "cleaning", cadence: "weekly", dayIndex: 0, time: "18:00", timeOfDay: "evening", defaultAssignee: "me" },
      { key: "o-c", title: "C at 06:00", category: "cleaning", cadence: "weekly", dayIndex: 0, time: "06:00", timeOfDay: "morning", defaultAssignee: "me" },
      { key: "o-d", title: "D bad time", category: "cleaning", cadence: "weekly", dayIndex: 0, time: "25:00", timeOfDay: "anytime", defaultAssignee: "me" }
    ];
    same("time ordering", genKeys(monday, tpls).map(function (c) { return c.templateKey; }), ["o-c", "o-b", "o-a", "o-d"]);
  })();

  // the routine
  (function () {
    var wk = Logic.generateWeek(new Date(2026, 10, 16));
    function on(di, filter) { return wk.filter(function (c) { return c.dayIndex === di && filter(c); }); }
    // A "Walk Roo, then her breakfast" card counts as one walk and one meal.
    function isWalk(c) { return c.category === "dog" && /walk|morning out/i.test(c.title); }
    function isMeal(c) { return c.category === "dog" && /breakfast|dinner/.test(c.title); }
    function who(list) { return list.map(function (c) { return c.assignee + "@" + c.time; }); }
    var ok = true;
    for (var di = 0; di < 7; di++) { if (on(di, isWalk).length !== 1 || on(di, isMeal).length !== 2) ok = false; }
    assert("routine: one planned walk and two meals every day", ok);
    assert("routine: old alternate walks removed", !wk.some(function (c) { return /^walk-roo-in-the/.test(c.templateKey); }));
    same("routine: the planned walk each day",
      [0, 1, 2, 3, 4, 5, 6].map(function (d) { return who(on(d, isWalk)).join(); }),
      ["me@null", "me@null", "me@null", "me@null", "me@null", "both@null", "both@null"]);
    function isDinner(c) { return c.title === "Roo's dinner"; }
    same("routine: Roo's dinner each day",
      [0, 1, 2, 3, 4, 5, 6].map(function (d) { return who(on(d, isDinner)).join(); }),
      ["me@18:15", "anna@17:30", "me@18:15", "anna@17:30", "me@17:30", "me@17:00", "me@17:00"]);
    assert("routine: every dinner card says when an evening walk is needed",
      wk.filter(isDinner).length === 7 && wk.filter(isDinner).every(function (c) { return /missed her big walk/.test(c.notes) && c.minutes === 5 && c.core; }));
    same("routine: weekday dinner cards keep the ids of the old walk-and-dinner cards, so old ticks and streaks count",
      [0, 1, 2, 3].map(function (d) { return on(d, isDinner)[0].instanceID; }),
      ["20261116|roo-pm-mon-wed|0", "20261116|roo-pm-tue-thu|1", "20261116|roo-pm-mon-wed|2", "20261116|roo-pm-tue-thu|3"]);
    eq("routine: week check-in on Sunday 17:30", on(6, function (c) { return c.templateKey === "week-check-in"; }).map(function (c) { return c.time + c.assignee; })[0], "17:30both");

    // merged cards
    // Monday to Friday: the morning is one walk-then-meal card.
    same("merged: one walk-then-meal card per weekday (Alex's morning, 35 min)",
      [0, 1, 2, 3, 4].map(function (d) { var m = on(d, isWalk).filter(isMeal); return m.length + ":" + (m[0] && m[0].assignee) + ":" + (m[0] && m[0].minutes); }),
      ["1:me:35", "1:me:35", "1:me:35", "1:me:35", "1:me:35"]);
    eq("merged: Monday morning card says the walk comes before work", on(0, isMeal)[0].notes, "30-minute walk, then her breakfast, before work.");
    var kitchen = wk.filter(function (c) { return c.templateKey === "kitchen-reset"; });
    eq("merged: one kitchen reset card a day", kitchen.length, 7);
    assert("merged: kitchen reset is Alex's, core, 25 minutes", kitchen.every(function (c) { return c.assignee === "me" && c.core && c.minutes === 25; }));
    var laundryOk = true;
    for (var ld = 0; ld < 7; ld++) {
      var l = on(ld, function (c) { return c.category === "laundry" && c.core; });
      if (l.length !== 1 || l[0].minutes !== 35) laundryOk = false;
    }
    assert("merged: one 35-minute laundry card a day", laundryOk);
    var retired = ["empty-dishwasher", "load-dishwasher", "wipe-down-sink-backsplash-and-windowsill", "unload-drying-rack",
      "load-laundry", "empty-laundry", "hang-laundry", "put-away-laundry", "roo-walk-am-mon-thu", "roo-breakfast-mon-thu",
      "roo-walk-pm-mon-thu", "roo-dinner-mon-thu", "roo-walk-am-fri", "roo-breakfast-fri", "walk-roo-in-the-morning", "walk-roo-in-the-evening",
      "roo-walk-pm-fri", "roo-walk-pm-sat", "roo-walk-pm-sun"];
    assert("merged: retired keys are gone from the plan", !Seed.TEMPLATES.some(function (t) { return retired.indexOf(t.key) >= 0; }));
    assert("merged: retired keys keep their minutes for old ticks", retired.every(function (k) { return Seed.RETIRED_MINUTES[k] > 0; }));
    var rooCore = [0, 4, 5].map(function (d) { return on(d, function (c) { return c.core && c.category === "dog"; }).length; });
    same("Roo's day counts the merged cards (Mon, Fri, Sat)", rooCore, [2, 2, 3]);
  })();

  // laundry alternates fairly: Alex has two Monday-to-Thursday days every week, which two flips weekly
  (function () {
    var a = Logic.generateWeek(new Date(2026, 10, 16)), b = Logic.generateWeek(new Date(2026, 10, 23));
    function alexDays(wk) { return wk.filter(function (c) { return c.category === "laundry" && c.core && c.assignee === "me"; }).map(function (c) { return c.dayIndex; }); }
    eq("laundry: Alex has two days a week", alexDays(a).length + "," + alexDays(b).length, "2,2");
    assert("laundry: Alex's days flip week to week", alexDays(a).join() !== alexDays(b).join());
  })();

  // no more than 6 core chores per person per day, across the 4 rotation weeks
  (function () {
    var worst = 0, where = "";
    for (var w = 0; w < 4; w++) {
      var mon = Logic.addWeeks(new Date(2026, 10, 16), w);
      var wk = Logic.generateWeek(mon);
      for (var di = 0; di < 7; di++) {
        var day = wk.filter(function (c) { return c.dayIndex === di; });
        ["me", "anna"].forEach(function (p) {
          var n = Game.coreFor(day, p, function (c) { return c.assignee; }).length;
          if (n > worst) { worst = n; where = Logic.stamp(mon) + " day " + di + " " + p; }
        });
      }
    }
    assert("core list: at most 6 per person per day over 4 rotation weeks", worst <= 6, "max " + worst + " at " + where);
  })();

  // office days: Anna's Roo-care before 18:00 moves to Alex at 17:30 unless swapped by hand
  (function () {
    var mon = new Date(2026, 10, 16);
    var wk = Logic.generateWeek(mon);
    var tueId = "20261116|roo-pm-tue-thu|1";
    function find(list, id) { return list.filter(function (c) { return c.instanceID === id; })[0]; }
    function office(days) { return function (ymd) { return days.indexOf(ymd) >= 0; }; }
    var none = function () { return false; };

    var flagged = Logic.applyOfficeDays(wk, mon, office(["20261117"]), none);
    var tue = find(flagged, tueId);
    eq("office day: Roo's Tuesday dinner moves from Anna to Alex", tue.assignee, "me");
    eq("office day: ...at 17:30", tue.time, "17:30");
    eq("office day: Thursday not flagged, still Anna's", find(flagged, "20261116|roo-pm-tue-thu|3").assignee, "anna");
    eq("office day: Anna's laundry (not Roo-care) unaffected",
      flagged.filter(function (c) { return c.dayIndex === 1 && c.category === "laundry"; })[0].assignee,
      wk.filter(function (c) { return c.dayIndex === 1 && c.category === "laundry"; })[0].assignee);
    eq("office day: not flagged -> unchanged", find(Logic.applyOfficeDays(wk, mon, none, none), tueId).assignee, "anna");
    var swapped = Logic.applyOfficeDays(wk, mon, office(["20261117"]), function (id) { return id === tueId; });
    eq("office day: a manual swap wins", find(swapped, tueId).assignee + "@" + find(swapped, tueId).time, "anna@17:30");
    var late = { category: "dog", assignee: "anna", time: "18:15" };
    eq("office day: Roo-care from 18:00 on stays Anna's", Logic.applyOfficeDay(late, true, false).assignee, "anna");
    eq("office day: original chore not mutated", find(wk, tueId).assignee, "anna");
    var weekend = Logic.applyOfficeDays(wk, mon, office(["20261121", "20261122"]), none);
    assert("office day: a flag on Saturday or Sunday changes nothing",
      weekend.every(function (c, i) { return c.assignee === wk[i].assignee && c.time === wk[i].time; }));
    var core = Game.coreFor(flagged.filter(function (c) { return c.dayIndex === 1; }), "me", function (c) { return c.assignee; });
    assert("office day: the moved card counts as Alex's core", core.some(function (c) { return c.instanceID === tueId; }));
  })();

  // rewards, team goal and balances
  (function () {
    var seedR = [
      { key: "t1", kind: "team", title: "Takeaway" },
      { key: "t2", kind: "team", title: "Film" },
      { key: "p1", kind: "personal", title: "Pick the film", cost: 40 }
    ];
    var docR = {
      t2: { ts: 5 },                                                 // tombstone (as Firebase returns it)
      p1: { v: { kind: "personal", title: "Pick the film", cost: 45 }, ts: 6 },
      "rw-x": { v: { kind: "personal", title: "Lie-in", cost: 100 }, ts: 7 }
    };
    var eff = Game.effectiveRewards(seedR, docR);
    same("rewards: tombstone removes, edit applies, new one added", eff.map(function (r) { return r.key + ":" + (r.cost || ""); }), ["t1:", "p1:45", "rw-x:100"]);
    var teams = [{ key: "t1", title: "A" }, { key: "t2", title: "B" }, { key: "t3", title: "C" }];
    eq("team goal: stored choice", Game.teamGoalFor(teams, "t3", 0).key, "t3");
    eq("team goal: default takes turns by week", Game.teamGoalFor(teams, null, 4).key, "t2");
    eq("team goal: removed choice falls back", Game.teamGoalFor(teams, "gone", 0).key, "t1");
    var reds = Game.redemptionList({
      a: { v: { who: "me", cost: 40, at: 1, fulfilled: true }, ts: 1 },
      b: { v: { who: "anna", cost: 60, at: 2 }, ts: 1 },
      c: { v: { who: "me", cost: 50, at: 3 }, ts: 1 },
      d: { ts: 9 }                                                   // cancelled
    });
    eq("balance: lifetime minus own redemptions", Game.balance(200, reds, "me"), 110);
    eq("balance: cancelled redemption refunds", Game.balance(200, reds, "anna"), 140);
    same("redemptions: outstanding first, newest first", Game.sortRedemptions(reds).map(function (r) { return r.key; }), ["c", "b", "a"]);
  })();

  // sync of the new sections (two-device simulation)
  (function () {
    var a = makeDoc(), b = makeDoc(), cloud = {};
    // A changes a reward and adds one; B receives
    a.rewards = { "p-pick-film": { v: { kind: "personal", title: "Pick the film", cost: 45 }, ts: 100 } };
    converge(a, b, cloud);
    eq("sync rewards: B receives the edit", b.rewards["p-pick-film"].v.cost, 45);
    // B deletes it (tombstone); A sees the deletion
    b.rewards["p-pick-film"] = { v: null, ts: 200 };
    converge(a, b, cloud);
    assert("sync rewards: A sees the tombstone", !a.rewards["p-pick-film"].v);
    assert("sync rewards: deleted reward gone from A's list",
      !Game.effectiveRewards(Seed.REWARDS, a.rewards).some(function (r) { return r.key === "p-pick-film"; }));

    // same-field conflict on the week's team goal: newer wins on both
    a.teamGoals = { "20261116": { v: "team-film", ts: 300 } };
    b.teamGoals = b.teamGoals || {};
    b.teamGoals["20261116"] = { v: "team-meal-out", ts: 301 };
    converge(a, b, cloud);
    eq("sync team goal conflict: A -> newer", a.teamGoals["20261116"].v, "team-meal-out");
    eq("sync team goal conflict: B -> newer", b.teamGoals["20261116"].v, "team-meal-out");

    // A redeems; B gets a 'redeem' change to announce, then marks it given
    a.redemptions = { "r-1": { v: { who: "me", key: "p-takeaway", title: "Choose the takeaway", cost: 60, at: 400, fulfilled: false }, ts: 400 } };
    syncRound(a, cloud);
    var ch = Merge.mergeDocInto(b, cloud);
    assert("sync redeem: B is told 'redeem' with who and title",
      ch.some(function (c) { return c.kind === "redeem" && c.who === "me" && c.title === "Choose the takeaway"; }));
    var rec = JSON.parse(JSON.stringify(b.redemptions["r-1"].v));
    rec.fulfilled = true;
    b.redemptions["r-1"] = { v: rec, ts: 500 };
    syncRound(b, cloud);
    var ch2 = Merge.mergeDocInto(a, cloud);
    assert("sync redeem: A is told it was given", ch2.some(function (c) { return c.kind === "redeemFulfilled" && c.value === true; }));
    eq("sync redeem: A sees fulfilled", a.redemptions["r-1"].v.fulfilled, true);

    // done field carries pts and owner through sync
    a.overrides["20261116|load-dishwasher|0"] = { done: { v: true, by: "me", at: 600, ts: 600, pts: 2, owner: "me" } };
    converge(a, b, cloud);
    eq("sync done: points travel with the tick", b.overrides["20261116|load-dishwasher|0"].done.pts, 2);
  })();

  // an old-shaped doc (no game sections) loads and merges without breaking
  (function () {
    var old = { settings: { meName: { v: "Alex", ts: 5 } }, overrides: {}, officeDays: {}, customTemplates: {}, templateEdits: {} };
    var n = RooHQ.Store.normalize(old);
    assert("normalize: old doc gains empty game sections", n.rewards && n.teamGoals && n.redemptions &&
      !Object.keys(n.rewards).length);
    var n2 = RooHQ.Store.normalize({ redemptions: { x: { v: { who: "me", cost: 1 }, ts: 1 } } });
    eq("normalize: keeps redemptions", n2.redemptions.x.v.cost, 1);
    var bare = makeDoc();
    var ok = true;
    try { Merge.mergeDocInto(bare, { rewards: { k: { v: { kind: "team", title: "T" }, ts: 1 } } }); Merge.newerFields(bare, {}); }
    catch (e) { ok = false; }
    assert("merge: doc without game sections takes them in", ok && bare.rewards.k.v.title === "T");
  })();

  // ============ One-off jobs ============
  // Adding, changing, ticking and removing on one phone, where they show, their points, then two phones at once,
  // and phones still running the version from before one-off jobs.
  (function () {
    var S = RooHQ.Store, d = S.getDoc(), Game = RooHQ.Game, savedJobs = d.oneoffs, savedDone = d.oneoffDone, savedStart = Seed.START;
    d.oneoffs = {}; d.oneoffDone = {};
    function titles(list) { return list.map(function (j) { return (j.done ? "x " : "") + j.title + (j.late ? " (late)" : ""); }); }

    var hoover = S.addOneoff({ title: "  Hoover   the landing ", due: "2026-12-23", who: "me", minutes: 30 }, "me");
    var mop = S.addOneoff({ title: "Mop the bathroom floors", due: "2026-12-23", who: "both", minutes: 20, notes: "Both bathrooms" }, "anna");
    var rod = S.addOneoff({ title: "Fix the curtain rod", due: "2026-12-26", who: "me" }, "me");
    var bins = S.addOneoff({ title: "Empty the bins upstairs" }, "anna");
    eq("oneoff: a job needs a title", S.addOneoff({ title: "   " }, "me"), null);
    same("oneoff: soonest day first, then those with no day", titles(S.getOneoffs()),
      ["Hoover the landing", "Mop the bathroom floors", "Fix the curtain rod", "Empty the bins upstairs"]);
    var h = S.getOneoffs()[0], b = S.getOneoffs()[3];
    same("oneoff: what is saved", [h.due, h.who, h.minutes, h.pts, h.by, b.due, b.who, b.minutes, b.by, b.notes],
      ["2026-12-23", "me", 30, 6, "me", null, "both", Seed.DEFAULT_MINUTES, "anna", null]);
    var x = S.addOneoff({ title: "X", due: "2026-02-30" });
    eq("oneoff: a made-up date is not kept", S.getOneoffs().filter(function (j) { return j.id === x; })[0].due, null);
    S.removeOneoff(x);

    var on = function (day, today) { return titles(Logic.oneoffsOn(S.getOneoffs(), day, today)); };
    same("show: a dated job is on its day, one with no day on today", [on("2026-12-21", "2026-12-21"), on("2026-12-23", "2026-12-21"), on("2026-12-26", "2026-12-21")],
      [["Empty the bins upstairs"], ["Hoover the landing", "Mop the bathroom floors"], ["Fix the curtain rod"]]);
    same("show: a job not done by its day moves to today, and says so", [on("2026-12-24", "2026-12-24"), on("2026-12-23", "2026-12-24")],
      [["Hoover the landing (late)", "Mop the bathroom floors (late)", "Empty the bins upstairs"], []]);
    eq("show: the day it was due reads well", Logic.dayLabel("2026-12-23"), "Wed 23 Dec");

    Seed.START = "20261221";
    S.setOneoffDone(hoover, true, "anna", "2026-12-24");
    S.setOneoffDone(mop, true, "anna", "2026-12-22");
    same("show: a done job stays on the day it was ticked", [on("2026-12-24", "2026-12-25"), on("2026-12-22", "2026-12-25"), on("2026-12-23", "2026-12-25")],
      [["x Hoover the landing"], ["x Mop the bathroom floors"], []]);
    var pts = d.oneoffDone[hoover].v;
    same("tick: points, who and the day are saved with the tick", [pts.pts, pts.by, pts.owner, pts.day], [6, "anna", "me", "2026-12-24"]);
    eq("tick: ticking twice changes nothing", S.setOneoffDone(hoover, true, "me"), false);
    same("points: to whoever ticked it, both for a Both job, in the week it was done",
      [Game.oneoffTally(d.oneoffDone, "20261221"), Game.oneoffTally(d.oneoffDone, "20261228")], [{ me: 4, anna: 10, team: 10 }, { me: 0, anna: 0, team: 0 }]);
    same("points: added to the week's points by tally", Game.tally({}, { prefix: "20261221", oneoffDone: d.oneoffDone }), { me: 4, anna: 10, team: 10 });
    S.changeOneoff(hoover, { minutes: 90, title: "Hoover the landing and stairs" });
    same("points: changing a ticked job keeps the points it earned", [Game.oneoffTally(d.oneoffDone).anna, S.getOneoffs()[0].done], [10, true]);
    S.setOneoffDone(bins, true, "me", "2026-12-20");
    eq("points: nothing before the start date", Game.oneoffTally(d.oneoffDone).me, 4);
    var lateDay = { v: { by: "me", at: new Date(2026, 11, 29, 10).getTime(), pts: 3 }, ts: 1 };
    d.oneoffDone.old = lateDay;
    eq("points: a tick saved without its day counts on the day it was made", Game.oneoffTally(d.oneoffDone, "20261228").me, 3);
    delete d.oneoffDone.old;
    S.setOneoffDone(hoover, false);
    same("tick: unticking takes the points back and puts the job back", [Game.oneoffTally(d.oneoffDone).anna, on("2026-12-24", "2026-12-24")[0]], [4, "Hoover the landing and stairs (late)"]);
    var week = Logic.generateWeek(Logic.dateFromStamp("20261221"), S.getCustomTemplates(), S.effectiveBaseTemplates());
    eq("points: one-off jobs are never cards of the week, so never in a streak or the team target",
      week.some(function (c) { return /^o-/.test(c.templateKey) || S.getOneoffs().some(function (j) { return j.title === c.title; }); }), false);
    Seed.START = savedStart;

    eq("change: the words can be changed", S.changeOneoff(rod, { title: "Put the spare room curtain rod back up", due: null, who: "both" }), true);
    var r = S.getOneoffs().filter(function (j) { return j.id === rod; })[0];
    same("change: a day can be taken off", [r.title, r.due, r.who, r.by], ["Put the spare room curtain rod back up", null, "both", "me"]);
    same("change: an empty title or no change saves nothing", [S.changeOneoff(rod, { title: " " }), S.changeOneoff(rod, { who: "both" }), S.changeOneoff("nope", { who: "me" })], [false, false, false]);
    d.oneoffs[rod].ts = Date.now() + 600000;
    var ahead = d.oneoffs[rod].ts; S.changeOneoff(rod, { minutes: 45 });
    assert("change: an edit wins over a phone whose clock is ahead", d.oneoffs[rod].ts > ahead);
    eq("remove: a job can be removed", S.removeOneoff(rod), true);
    same("remove: it is gone and leaves a mark so the removal syncs", [S.getOneoffs().some(function (j) { return j.id === rod; }), d.oneoffs[rod].v, typeof d.oneoffs[rod].ts], [false, null, "number"]);
    d.oneoffs.odd = { v: "x", ts: 1 }; d.oneoffs.none = { ts: 1 }; d.oneoffs.bad = { v: { title: 5, due: 7, who: "roo", minutes: "lots" }, ts: 1 };
    var odd = S.getOneoffs().filter(function (j) { return j.id === "bad"; })[0];
    same("odd saved values do not break the list", [S.getOneoffs().length, odd.title, odd.due, odd.who, odd.minutes], [4, "5", null, "both", Seed.DEFAULT_MINUTES]);
    d.oneoffs = savedJobs; d.oneoffDone = savedDone;
    S.save();

    // ---- two phones ----
    var a, b2, cloud, job = function (title) { return { title: title, due: "2026-12-23", who: "both", minutes: 10, at: 1, by: "me" }; };
    function start() { a = makeDoc(); b2 = makeDoc(); cloud = {}; a.oneoffs = { one: { v: job("Clean the sinks"), ts: 10 } }; converge(a, b2, cloud); }
    function sees(doc) { d.oneoffs = doc.oneoffs || {}; d.oneoffDone = doc.oneoffDone || {}; var out = titles(S.getOneoffs()); d.oneoffs = savedJobs; d.oneoffDone = savedDone; return out; }
    function onPhone(doc, fn) { d.oneoffs = doc.oneoffs || (doc.oneoffs = {}); d.oneoffDone = doc.oneoffDone || (doc.oneoffDone = {}); fn(); d.oneoffs = savedJobs; d.oneoffDone = savedDone; }
    start();
    same("sync: a job added on one phone reaches the other", sees(b2), ["Clean the sinks"]);
    onPhone(a, function () { S.addOneoff({ title: "Scrape the stairs" }, "me"); }); onPhone(b2, function () { S.addOneoff({ title: "Wash the skirting boards" }, "anna"); }); converge(a, b2, cloud);
    same("sync: jobs added on both phones at once are both kept", [sees(a).length, sees(b2).length, sees(a).join() === sees(b2).join()], [3, 3, true]);
    start(); onPhone(a, function () { S.setOneoffDone("one", true, "me", "2026-12-23"); }); onPhone(b2, function () { S.changeOneoff("one", { title: "Clean both sinks" }); }); converge(a, b2, cloud);
    same("sync: a tick and an edit at the same time both land", [sees(a), sees(b2)], [["x Clean both sinks"], ["x Clean both sinks"]]);
    start(); onPhone(a, function () { S.changeOneoff("one", { who: "me" }); }); onPhone(b2, function () { S.changeOneoff("one", { minutes: 25 }); });
    b2.oneoffs.one.ts += 1; converge(a, b2, cloud);   // the second phone's edit was the later one
    same("sync: two edits at once end the same on both phones, the newest winning", [a.oneoffs.one, a.oneoffs.one.v.who, a.oneoffs.one.v.minutes], [b2.oneoffs.one, "both", 25]);
    start(); onPhone(b2, function () { S.removeOneoff("one"); }); onPhone(a, function () { S.setOneoffDone("one", true, "me"); }); converge(a, b2, cloud);
    same("sync: a late tick does not bring back a removed job", [sees(a), sees(b2)], [[], []]);
    start(); onPhone(a, function () { S.setOneoffDone("one", true, "me"); }); converge(a, b2, cloud); onPhone(b2, function () { S.setOneoffDone("one", false); }); converge(a, b2, cloud);
    same("sync: unticking on the other phone reaches the first", [sees(a), sees(b2)], [["Clean the sinks"], ["Clean the sinks"]]);
    var news = Merge.mergeDocInto(makeDoc(), { oneoffs: { x: { v: job("Mop"), ts: 1 } }, oneoffDone: { x: { v: { by: "anna", at: 2 }, ts: 2 } } });
    same("sync: the other phone hears what was added and ticked", news.map(function (c) { return [c.kind, c.title, c.by].join(); }), ["oneoffAdd,Mop,me", "oneoffDone,Mop,anna"]);

    // A phone still on the version before one-off jobs: its Store keeps only the sections it knows, its merge
    // ignores the rest, and it sends only the fields it knows. Shown here by leaving the new sections out.
    function oldPhone(doc) {
      var kept = {};
      ["settings", "overrides", "officeDays", "customTemplates", "templateEdits", "rewards", "teamGoals", "redemptions", "shopping", "bought"].forEach(function (k) { if (doc[k]) kept[k] = doc[k]; });
      return kept;
    }
    function oldRound(device, cloud) {
      var cut = Merge.FIELD_SECTIONS.splice(Merge.FIELD_SECTIONS.indexOf("oneoffs"), 2);
      try {
        Merge.mergeDocInto(device, oldPhone(cloud));
        applyUpdate(cloud, Merge.newerFields(device, oldPhone(cloud)));
      } finally { Array.prototype.push.apply(Merge.FIELD_SECTIONS, cut); }
    }
    a = makeDoc(); var old = oldPhone(makeDoc()); cloud = {};
    a.oneoffs = { one: { v: job("Clean the fridge"), ts: 10 } }; a.oneoffDone = { one: { v: { by: "me", at: 11, pts: 2, owner: "both", day: "2026-12-23" }, ts: 11 } };
    syncRound(a, cloud);
    old.overrides["20261221|kitchen-reset"] = { done: { v: true, by: "anna", at: 20, ts: 20 } };
    old.shopping = { s: { v: { text: "Milk", at: 1, by: "anna" }, ts: 20 } };
    oldRound(old, cloud); oldRound(old, cloud);
    assert("old phone: its ticks still reach the shared copy", cloud.overrides["20261221|kitchen-reset"].done.v && cloud.shopping.s.v.text === "Milk");
    same("old phone: it never removes or changes the one-off jobs", [cloud.oneoffs.one.v.title, cloud.oneoffDone.one.v.by, old.oneoffs, old.oneoffDone], ["Clean the fridge", "me", undefined, undefined]);
    syncRound(a, cloud);
    same("old phone: and the new phone gets its ticks, keeping its own jobs", [a.overrides["20261221|kitchen-reset"].done.by, sees(a)], ["anna", ["x Clean the fridge"]]);
    var fresh = makeDoc(); syncRound(fresh, cloud);
    same("new phone: one starting from an old-shaped copy takes in the jobs", sees(fresh), ["x Clean the fridge"]);
    same("new phone: it sends only one-off fields it changed, never the whole section",
      Object.keys((function () { onPhone(a, function () { S.addOneoff({ title: "Hoover" }, "me"); }); return Merge.newerFields(a, cloud); })()).map(function (k) { return k.split("/")[0]; }), ["oneoffs"]);
    var n = RooHQ.Store.normalize({ settings: {}, overrides: {}, oneoffs: { q: { v: job("Q"), ts: 1 } } });
    same("normalize: keeps one-off jobs, and an old copy gains empty sections", [n.oneoffs.q.v.title, Object.keys(RooHQ.Store.normalize({}).oneoffDone).length], ["Q", 0]);
    S.save();
  })();

  // ============ Holiday days ============
  // A day with no house jobs: only Roo's care, anything already ticked, and one-off jobs. Neutral for streaks,
  // and its hidden jobs drop out of the team target. Then two phones, and a phone from before holidays.
  (function () {
    var S = RooHQ.Store, d = S.getDoc(), Game = RooHQ.Game, savedStart = Seed.START;
    var saved = { holidays: d.holidays, overrides: d.overrides, oneoffs: d.oneoffs, oneoffDone: d.oneoffDone };
    d.holidays = {}; d.overrides = {}; d.oneoffs = {}; d.oneoffDone = {};
    Seed.START = "20261221";
    var MON = Logic.dateFromStamp("20261221"), XMAS = "2026-12-25", FRI = 4;
    function week() { return Logic.applyHolidays(Logic.generateWeek(MON, S.getCustomTemplates(), S.effectiveBaseTemplates()), MON, S.isHoliday, S.isDone); }
    function friday() { return week().filter(function (c) { return c.dayIndex === FRI; }); }
    function keys(list) { return list.map(function (c) { return c.templateKey; }).sort().join(","); }
    var rooKeys = keys(friday().filter(function (c) { return Seed.CATEGORIES[c.category].rooCare; }));
    var before = friday(), targetBefore = Game.teamTarget(week());
    var houseCore = before.filter(function (c) { return c.core && !Seed.CATEGORIES[c.category].rooCare; });
    assert("holiday: a normal Friday has house jobs and Roo's care", houseCore.length > 0 && rooKeys.split(",").length >= 2, keys(before));

    // A house job ticked before the day is marked keeps its points and still shows as done.
    var ticked = houseCore[0];
    S.setDone(ticked.instanceID, true, "anna", { pts: Game.points(ticked.minutes), owner: "anna" });
    var ptsBefore = Game.tally(d.overrides, { prefix: "20261221" }).anna;

    eq("holiday: a made-up date is refused", S.setHoliday("2026-02-30", true, "me", "x"), false);
    eq("holiday: a day can be marked", S.setHoliday(XMAS, true, "me", "  Christmas   Day "), true);
    same("holiday: what is saved", [S.getHoliday(XMAS).name, S.getHoliday(XMAS).by, d.holidays[XMAS].v.name, typeof d.holidays[XMAS].ts], ["Christmas Day", "me", "Christmas Day", "number"]);
    eq("holiday: marking it again with the same name changes nothing", S.setHoliday(XMAS, true, "anna", "Christmas Day"), false);
    eq("holiday: other days are not holidays", S.isHoliday("2026-12-24"), false);

    var on = friday();
    eq("holiday: Roo's care still shows", keys(on.filter(function (c) { return Seed.CATEGORIES[c.category].rooCare; })), rooKeys);
    same("holiday: the other house jobs are not shown, apart from the one already ticked",
      on.filter(function (c) { return !Seed.CATEGORIES[c.category].rooCare; }).map(function (c) { return [c.templateKey, S.isDone(c.instanceID)]; }), [[ticked.templateKey, true]]);
    eq("holiday: a ticked job keeps its points", Game.tally(d.overrides, { prefix: "20261221" }).anna, ptsBefore);
    var hidden = 0;
    houseCore.forEach(function (c) { if (c !== ticked) hidden += Game.points(c.minutes); });
    eq("holiday: the hidden core jobs leave the team target", Game.teamTarget(week()), targetBefore - hidden);
    eq("holiday: other days are untouched", keys(week().filter(function (c) { return c.dayIndex === 3; })),
      keys(Logic.generateWeek(MON, S.getCustomTemplates(), S.effectiveBaseTemplates()).filter(function (c) { return c.dayIndex === 3; })));

    var job = S.addOneoff({ title: "Lay the table", due: XMAS, who: "both", minutes: 15 }, "me");
    same("holiday: one-off jobs for the day still show", Logic.oneoffsOn(S.getOneoffs(), XMAS, "2026-12-21").map(function (j) { return j.title; }), ["Lay the table"]);
    S.removeOneoff(job);

    eq("holiday: the name can be changed", S.setHoliday(XMAS, true, "anna", "Christmas"), true);
    same("holiday: a new name keeps who marked it", [S.getHoliday(XMAS).name, S.getHoliday(XMAS).by], ["Christmas", "me"]);
    eq("holiday: it can be taken off", S.setHoliday(XMAS, false), true);
    same("holiday: taking it off leaves a mark so it syncs", [S.isHoliday(XMAS), d.holidays[XMAS].v, typeof d.holidays[XMAS].ts], [false, null, "number"]);
    eq("holiday: taking it off brings the jobs back", keys(friday()), keys(before));
    eq("holiday: and the team target", Game.teamTarget(week()), targetBefore);
    eq("holiday: taking off a day that is not one changes nothing", S.setHoliday(XMAS, false), false);
    d.holidays.odd = { v: "x", ts: 1 }; d.holidays["2026-12-26"] = { v: { name: 7, by: "roo" }, ts: 1 };
    same("holiday: odd saved values do not break it", [S.isHoliday("odd"), S.getHoliday("2026-12-26").name, S.getHoliday("2026-12-26").by], [false, "7", null]);

    // Streaks: each day Alex has one core chore. Sat 19 and Mon 21 done, Sun 20 a holiday with nothing done.
    var tw = function (mon) { return [0, 1, 2, 3, 4, 5, 6].map(function (i) { return { instanceID: Logic.stamp(mon) + "|core|" + i, dayIndex: i, core: true, assignee: "me" }; }); };
    var done = {}, isDone = function (id) { return !!done[id]; }, asg = function (c) { return c.assignee; };
    var hol = {}, isHol = function (day) { return !!hol[day]; };
    Seed.START = "20261214";
    done["20261214|core|5"] = true; done["20261221|core|0"] = true;
    var tue = new Date(2026, 11, 22);
    eq("streak: without the holiday, the missed Sunday breaks it", Game.streak("me", tue, tw, asg, isDone, 60, isHol), 1);
    hol["2026-12-20"] = true;
    eq("streak: a holiday does not break it, and does not add to it", Game.streak("me", tue, tw, asg, isDone, 60, isHol), 2);
    done["20261214|core|6"] = true;
    eq("streak: a holiday with its jobs done still does not add to it", Game.streak("me", tue, tw, asg, isDone, 60, isHol), 2);
    hol["2026-12-22"] = true; done["20261221|core|1"] = true;
    eq("streak: today as a holiday adds nothing, even when done", Game.streak("me", tue, tw, asg, isDone, 60, isHol), 2);
    eq("streak: older callers without holidays work as before", Game.streak("me", tue, tw, asg, isDone, 60), 4);

    d.holidays = saved.holidays; d.overrides = saved.overrides; d.oneoffs = saved.oneoffs; d.oneoffDone = saved.oneoffDone;
    Seed.START = savedStart;
    S.save();

    // ---- two phones ----
    function onPhone(doc, fn) { var h = d.holidays; d.holidays = doc.holidays || (doc.holidays = {}); try { fn(); } finally { d.holidays = h; } }
    var a = makeDoc(), b2 = makeDoc(), cloud = {};
    onPhone(a, function () { S.setHoliday(XMAS, true, "me", "Christmas Day"); });
    converge(a, b2, cloud);
    same("sync: a holiday marked on one phone reaches the other", [b2.holidays[XMAS].v.name, cloud.holidays[XMAS].v.by], ["Christmas Day", "me"]);
    onPhone(b2, function () { S.setHoliday(XMAS, false); }); converge(a, b2, cloud);
    same("sync: taking it off on the other phone reaches the first", [a.holidays[XMAS].v, cloud.holidays[XMAS].v], [null, null]);
    var news = Merge.mergeDocInto(makeDoc(), { holidays: { "2026-12-24": { v: { by: "anna", at: 1, name: "Christmas Eve" }, ts: 2 } } });
    same("sync: the other phone hears about it", news.map(function (c) { return [c.kind, c.day, c.value, c.name, c.by].join(); }), ["holiday,2026-12-24,true,Christmas Eve,anna"]);
    same("new phone: it sends only the day it changed, never the whole section",
      Object.keys((function () { onPhone(a, function () { S.setHoliday("2026-12-31", true, "me"); }); return Merge.newerFields(a, cloud); })()), ["holidays/2026-12-31"]);

    // A phone from before holidays keeps only the sections it knows and sends only those.
    function oldPhone(doc) {
      var kept = {};
      ["settings", "overrides", "officeDays", "customTemplates", "templateEdits", "rewards", "teamGoals", "redemptions", "shopping", "bought", "oneoffs", "oneoffDone"].forEach(function (k) { if (doc[k]) kept[k] = doc[k]; });
      return kept;
    }
    syncRound(a, cloud);
    var cut = Merge.FIELD_SECTIONS.splice(Merge.FIELD_SECTIONS.indexOf("holidays"), 1), old = oldPhone(makeDoc());
    try {
      old.overrides["20261221|kitchen-reset|4"] = { done: { v: true, by: "anna", at: 30, ts: 30 } };
      Merge.mergeDocInto(old, oldPhone(cloud)); applyUpdate(cloud, Merge.newerFields(old, oldPhone(cloud)));
    } finally { Array.prototype.push.apply(Merge.FIELD_SECTIONS, cut); }
    same("old phone: it never removes or changes a holiday", [cloud.holidays["2026-12-31"].v && cloud.holidays["2026-12-31"].v.by, old.holidays, cloud.overrides["20261221|kitchen-reset|4"].done.by], ["me", undefined, "anna"]);
    var n = S.normalize({ settings: {}, holidays: { "2026-12-25": { v: { by: "me", at: 1, name: null }, ts: 1 } } });
    same("normalize: keeps holidays, and an old copy gains an empty section", [n.holidays["2026-12-25"].v.by, Object.keys(S.normalize({}).holidays).length], ["me", 0]);
    S.save();
  })();

  // ============ Edit chore form ============
  // Runs index.html, store.js and app.js on a separate page with storage of its own and no sync, so the plan
  // saved on this device is never read or changed. Browsers only allow this through a server, not from a file.
  var notRun = "";
  function readFile(path) {
    try {
      var x = new XMLHttpRequest();
      x.open("GET", path, false);
      x.send();
      return x.status === 200 ? x.responseText : null;
    } catch (e) { return null; }
  }
  var formFiles = ["index.html", "js/store.js", "js/app.js"].map(readFile);
  if (formFiles.some(function (f) { return !f; })) {
    notRun = "The Edit chore form tests did not run. Start serve.ps1 and open this page from http://localhost:8123/tests.html.";
  } else (function () {
    function openApp() {
      var kept = { "roohq.phoneOwner": "me" };
      var storage = {
        getItem: function (k) { return kept.hasOwnProperty(k) ? kept[k] : null; },
        setItem: function (k, v) { kept[k] = String(v); }
      };
      var page = new DOMParser().parseFromString(formFiles[0], "text/html");
      var win = {
        addEventListener: function () {},
        RooHQ: { Seed: Seed, Logic: Logic, Merge: Merge, Game: RooHQ.Game, Sync: { init: function () {}, autoConnect: function () {} } }
      };
      [formFiles[1], formFiles[2]].forEach(function (code) {
        new Function("window", "document", "localStorage", "navigator", "history", "location", "setTimeout", code)(
          win, page, storage, {}, {}, {}, function () {});
      });
      var S = win.RooHQ.Store;
      var who = page.getElementById("choreWho");
      return {
        page: page, who: who, S: S,
        edit: function (key) { page.querySelector('.edit-btn[data-key="' + key + '"]').click(); },
        save: function () { page.getElementById("saveChoreBtn").click(); },
        choices: function () { return [].map.call(who.options, function (o) { return o.text; }).join(", "); },
        saved: function (key) { return JSON.stringify(S.getTemplateEdit(key)); },
        owners: function (key) {
          return Logic.generateWeek(new Date(2026, 11, 21), [], S.effectiveBaseTemplates())
            .filter(function (c) { return c.templateKey === key; }).map(function (c) { return c.assignee; }).join(",");
        }
      };
    }

    var app = openApp(), turns = app.owners("laundry");
    assert("form: laundry starts out taking turns", turns === "me,anna,me,anna" || turns === "anna,me,anna,me", turns);
    app.edit("laundry");
    eq("form: laundry offers Take turns", app.choices(), "Both, Alex, Anna, Take turns");
    eq("form: laundry has Take turns selected", app.who.value, "alternate");
    app.save();
    eq("form: saving laundry unchanged stores nothing", app.saved("laundry"), "null");
    app.edit("laundry");
    app.page.getElementById("choreNotes").value = "Towels too";
    app.save();
    eq("form: a new note on laundry stores only the note", app.saved("laundry"), '{"notes":"Towels too"}');
    eq("form: laundry still takes turns after a new note", app.owners("laundry"), turns);
    [["me", "me,me,me,me"], ["anna", "anna,anna,anna,anna"], ["both", "both,both,both,both"], ["alternate", turns]].forEach(function (c) {
      app.edit("laundry");
      app.who.value = c[0];
      app.save();
      eq("form: laundry can be set to " + c[0], app.owners("laundry"), c[1]);
      app.edit("laundry");
      eq("form: laundry opens again on " + c[0], app.who.value, c[0]);
      eq("form: laundry set to " + c[0] + " still offers Take turns", app.choices(), "Both, Alex, Anna, Take turns");
    });

    app = openApp();
    app.edit("kitchen-reset");
    eq("form: other chores offer the same three choices", app.choices(), "Both, Alex, Anna");
    eq("form: other chores open on their owner", app.who.value, "me");
    app.save();
    eq("form: saving another chore unchanged stores nothing", app.saved("kitchen-reset"), "null");
    app.page.getElementById("addChoreBtn").click();
    eq("form: a new chore offers the same three choices", app.choices(), "Both, Alex, Anna");
    eq("form: a new chore opens on Both", app.who.value, "both");

    // One-off jobs, added from the same ＋ button.
    app = openApp();
    var P = app.page, S2 = app.S, $p = function (id) { return P.getElementById(id); };
    $p("addChoreBtn").click();
    $p("choreTitle").value = "Clean the fridge";
    P.querySelector('#choreKindRow [data-kind="once"]').click();
    same("form: Just once moves to the one-off form and keeps the words",
      [$p("choreSheet").hidden, $p("oneoffSheet").hidden, $p("oneoffTitle").value, $p("oneoffWho").value], [true, false, "Clean the fridge", "both"]);
    $p("oneoffWho").value = "anna";
    $p("oneoffMinutes").value = "25";
    $p("saveOneoffBtn").click();
    var made = S2.getOneoffs();
    same("form: a one-off job with no day is saved", [made.length, made[0] && made[0].title, made[0] && made[0].who, made[0] && made[0].minutes, made[0] && made[0].due, $p("oneoffSheet").hidden],
      [1, "Clean the fridge", "anna", 25, null, true]);
    var todayHead = $p("day-" + Logic.dayIndexOf(new Date())), heads = [].slice.call(P.querySelectorAll(".day-head"));
    var nextHead = heads[heads.indexOf(todayHead) + 1], card = P.querySelector(".chore.oneoff");
    assert("form: it shows on today, under One-off jobs", !!card && !!(todayHead.compareDocumentPosition(card) & 4) && (!nextHead || !!(card.compareDocumentPosition(nextHead) & 4)) &&
      card.parentNode.previousElementSibling.textContent === "One-off jobs");
    P.querySelector('.oneoff [data-act="oneoff-done"]').click();
    same("form: ticking it saves who did it, and the card shows it done", [S2.getOneoffs()[0].done, S2.getOneoffs()[0].doneBy, !!P.querySelector(".chore.oneoff.done")], [true, "me", true]);
    P.querySelector('.oneoff [data-act="oneoff-who"][data-role="both"]').click();
    eq("form: who does it can be changed on the card", S2.getOneoffs()[0].who, "both");
    P.querySelector('.oneoff [data-act="oneoff-edit"]').click();
    same("form: editing opens the job as saved", [$p("oneoffSheetTitle").textContent, $p("oneoffTitle").value, $p("oneoffMinutes").value, $p("oneoffKindRow").hidden, $p("deleteOneoffBtn").hidden],
      ["Edit one-off job", "Clean the fridge", "25", true, false]);
    $p("oneoffDue").value = "2027-01-04";
    $p("oneoffNotes").value = "Shelves too";
    $p("saveOneoffBtn").click();
    same("form: a day and a note can be added", [S2.getOneoffs().length, S2.getOneoffs()[0].due, S2.getOneoffs()[0].notes, S2.getOneoffs()[0].done], [1, "2027-01-04", "Shelves too", true]);
    $p("addChoreBtn").click();
    P.querySelector('#choreKindRow [data-kind="once"]').click();
    $p("oneoffTitle").value = "Wash the skirting boards";
    P.querySelector('#oneoffKindRow [data-kind="repeat"]').click();
    same("form: Repeats goes back to the chore form, keeping the words", [$p("oneoffSheet").hidden, $p("choreSheet").hidden, $p("choreTitle").value, $p("choreKindRow").hidden], [true, false, "Wash the skirting boards", false]);
    app.edit("kitchen-reset");
    eq("form: editing a chore has no Just once choice", $p("choreKindRow").hidden, true);

    // A holiday, marked and taken off from the day's 🎉 button.
    app = openApp(); P = app.page; S2 = app.S;
    var di = Logic.dayIndexOf(new Date()), dayIso = Logic.isoDay(new Date());
    function cardsToday() {
      var head = $p("day-" + di), out = [], el = head.nextElementSibling;
      while (el && !el.classList.contains("day-head")) { [].forEach.call(el.querySelectorAll(".chore"), function (c) { out.push(c); }); if (el.classList.contains("chore")) out.push(el); el = el.nextElementSibling; }
      return out;
    }
    var all = cardsToday().length;
    P.querySelector('#day-' + di + ' [data-act="holiday"]').click();
    same("form: the holiday sheet opens on that day, ready to mark it", [$p("holidaySheet").hidden, $p("holidayOn").checked, $p("holidayName").disabled, $p("holidaySheetTitle").textContent],
      [false, true, false, Seed.DAY_FULL[di] + " " + new Date().getDate() + " " + ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][new Date().getMonth()]]);
    $p("holidayOn").checked = false;
    $p("holidayOn").dispatchEvent(new Event("change"));
    eq("form: switched off, there is no name to give", $p("holidayName").disabled, true);
    $p("holidayOn").checked = true;
    $p("holidayOn").dispatchEvent(new Event("change"));
    $p("holidayName").value = "Boxing Day";
    $p("saveHolidayBtn").click();
    var banner = P.querySelector(".holiday-banner");
    same("form: saving marks the day, with its name", [$p("holidaySheet").hidden, S2.getHoliday(dayIso) && S2.getHoliday(dayIso).name, !!banner && /Boxing Day/.test(banner.textContent) && /no house jobs/.test(banner.textContent)],
      [true, "Boxing Day", true]);
    assert("form: on a holiday only Roo's cards are left", cardsToday().length < all && cardsToday().every(function (c) { return c.classList.contains("roo"); }), cardsToday().length + " of " + all);
    P.querySelector('#day-' + di + ' [data-act="holiday"]').click();
    same("form: it opens again as saved", [$p("holidayOn").checked, $p("holidayName").value], [true, "Boxing Day"]);
    $p("holidayOn").checked = false;
    $p("saveHolidayBtn").click();
    same("form: taking it off brings the jobs back", [S2.isHoliday(dayIso), !!P.querySelector(".holiday-banner"), cardsToday().length], [false, false, all]);
  })();

  // ---- report ----
  var pass = results.filter(function (r) { return r.pass; }).length;
  var total = results.length;
  window.__rooTests = { pass: pass, total: total, results: results, notRun: notRun };

  var out = document.getElementById("out");
  if (out) {
    out.innerHTML =
      '<h2 class="' + (pass === total && !notRun ? "ok" : "bad") + '">' +
      (pass !== total ? "✗ " : notRun ? "" : "✓ ") + pass + " / " + total + " passed" + (notRun ? ", some not run" : "") + "</h2>" +
      (notRun ? '<p class="bad">' + notRun + "</p>" : "") +
      results.map(function (r) {
        return '<div class="t ' + (r.pass ? "ok" : "bad") + '">' +
          (r.pass ? "✓" : "✗") + " " + r.name + (r.pass ? "" : " — " + r.detail) + "</div>";
      }).join("");
  }
})();
