/*
 * store.js — Life HQ
 * Local-first state. The base plan is generated from the seed on each device; we persist only
 * the *diffs*: per-chore overrides (who's it / done) keyed by a deterministic instance id, plus
 * a few settings and Anna's office days. Every field carries a timestamp so two phones merge
 * cleanly (last edit to a given field wins). This is also exactly what gets synced.
 */
window.RooHQ = window.RooHQ || {};

(function (RooHQ) {
  "use strict";

  // A move to a new version that is cut off can open once with some files of the old one, and version 24 has no
  // Logic.person. Without this it would open with no chores. app.js does the same.
  var person = RooHQ.Logic.person || function (role) { return role === "me" || role === "anna" ? role : "both"; };

  // The app was called Roo HQ until 17 December 2026. The "roohq" storage keys stay, or phones would lose their plan.
  var LS_KEY = "roohq.doc.v1";
  var PHONE_KEY = "roohq.phoneOwner";   // local only, never synced: whose phone this is

  function now() { return Date.now(); }

  // Today's date, which a change to the plan is marked with. It is this device's own, unless setToday is given
  // a function that returns a Date: a server's clock can be on another day from the house's.
  var todayFn = null;
  function setToday(fn) { todayFn = fn || null; }
  function today() { return (todayFn && todayFn()) || new Date(); }
  function todayStamp() { return RooHQ.Logic.stamp(today()); }
  function tomorrowStamp() { return RooHQ.Logic.stamp(RooHQ.Logic.dateForDayIndex(today(), 1)); }

  // A field with a new value. Always later than the copy it replaces, so a phone whose clock is behind still wins when
  // it changes something. How much later varies then: two phones that both change that copy before hearing from each
  // other would otherwise give their changes one time, and each would keep its own.
  function newField(v, was) {
    var t = now(), last = was && typeof was.ts === "number" ? was.ts : 0;
    if (last >= t) t = last + 1 + (last > t ? Math.floor(Math.random() * 1000) : 0);
    return { v: v, ts: t };
  }

  // What each section holds. The list of them is Merge.FIELD_SECTIONS, plus the three written out in emptyDoc.
  //  overrides:       instanceID -> { assignee:{v,ts}, done:{v,by,at,pts,owner,ts} }
  //  officeDays:      yyyymmdd -> { v:bool, ts }
  //  customTemplates: key -> { v: templateObject | null (deleted), ts }
  //  templateEdits:   seed key -> { v: { ...patched fields, since?, missed?, deleted? }, ts }
  //  rewards:         reward key -> { v: { kind, title, cost? } | null (deleted), ts }
  //  teamGoals:       week stamp (Monday yyyymmdd) -> { v: team reward key, ts }
  //  redemptions:     id -> { v: { who, key, title, cost, at, fulfilled, fulfilledAt } | null, ts }
  //  shopping:        id -> { v: { text, at, by } | null (removed), ts }
  //  bought:          the same id -> { v: { by, at }, ts }, apart from the words so a tick and an edit can both land
  //  oneoffs:         id -> { v: { title, due: "YYYY-MM-DD" | null, who, minutes, notes, at, by } | null (removed), ts }
  //  oneoffDone:      the same id -> { v: { by, at, pts, owner, day: "YYYY-MM-DD" } | null (not done), ts }
  //  holidays:        "YYYY-MM-DD" -> { v: { by, at, name } | null (not a holiday), ts }
  function emptyDoc() {
    var d = {
      settings: {
        meName: { v: "Alex", ts: 0 },
        annaName: { v: "Anna", ts: 0 },
        mowingInSeason: { v: true, ts: 0 }        // also `since`, the day after it was last switched on
      },
      overrides: {},
      officeDays: {}
    };
    RooHQ.Merge.FIELD_SECTIONS.forEach(function (k) { d[k] = {}; });
    return d;
  }

  var doc = emptyDoc();
  var listeners = [];

  function load() {
    try {
      var raw = localStorage.getItem(LS_KEY);
      doc = raw ? normalize(JSON.parse(raw)) : emptyDoc();
    } catch (e) { doc = emptyDoc(); }
    return doc;
  }

  function normalize(d) {
    var base = emptyDoc();
    if (!d || typeof d !== "object") return base;
    if (d.settings) {
      ["meName", "annaName", "mowingInSeason"].forEach(function (k) {
        // Only adopt explicitly-set values (ts > 0). A ts:0 entry is just the old default,
        // so we fall back to the current code default — this lets default renames roll out.
        if (d.settings[k] && typeof d.settings[k].ts === "number" && d.settings[k].ts > 0) {
          base.settings[k] = d.settings[k];
        }
      });
    }
    ["overrides", "officeDays"].concat(RooHQ.Merge.FIELD_SECTIONS).forEach(function (k) {
      if (d[k] && typeof d[k] === "object") base[k] = d[k];
    });
    return base;
  }

  function save() {
    try { localStorage.setItem(LS_KEY, JSON.stringify(doc)); } catch (e) { notSaved(); }
  }

  // The device would not keep the plan, usually because its storage is full. Listeners are told once.
  var toldNotSaved = false;
  function notSaved() {
    if (toldNotSaved) return;
    toldNotSaved = true;
    emit("notSaved", []);
  }

  function emit(source, patches, extra) {
    var ev = { source: source, patches: patches || [] };
    if (extra) { for (var k in extra) { if (extra.hasOwnProperty(k)) ev[k] = extra[k]; } }
    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i](ev); } catch (e) {}
    }
  }

  // --- reads -------------------------------------------------------------

  function name(role) {
    if (role === "me") return cleanWords(doc.settings.meName.v, 60) || "Alex";
    if (role === "anna") return cleanWords(doc.settings.annaName.v, 60) || "Anna";
    if (role === "both") return "Both";
    return role;
  }

  function mowingInSeason() { return !!doc.settings.mowingInSeason.v; }

  function assigneeFor(chore) {
    var o = doc.overrides[chore.instanceID];
    return person(o && o.assignee && typeof o.assignee.v === "string" ? o.assignee.v : chore.assignee);
  }

  // True when someone swapped this instance by hand (that beats automatic rules like office days).
  function hasAssigneeOverride(instanceID) {
    var o = doc.overrides[instanceID];
    return !!(o && o.assignee && typeof o.assignee.v === "string");
  }

  function doneInfo(instanceID) {
    var o = doc.overrides[instanceID];
    if (o && o.done) return { done: !!o.done.v, by: o.done.by || null, at: o.done.at || null, pts: o.done.pts };
    return { done: false, by: null, at: null };
  }

  function isDone(instanceID) { return doneInfo(instanceID).done; }

  function isOfficeDay(ymd) {
    var f = doc.officeDays[ymd];
    return !!(f && f.v);
  }

  // --- writes (local) ----------------------------------------------------

  function setName(role, value) {
    var key = role === "me" ? "meName" : "annaName";
    var clean = (value || "").trim();
    var field = newField(clean || (role === "me" ? "Alex" : "Anna"), doc.settings[key]);
    doc.settings[key] = field;
    save();
    var patches = [{ path: "settings/" + key, value: field }];
    emit("local", patches);
  }

  function setMowingInSeason(on) {
    var was = doc.settings.mowingInSeason, field = newField(!!on, was);
    if (on && !was.v) field.since = tomorrowStamp();   // seasonal jobs count from the day after they are shown again
    else if (was.since) field.since = was.since;
    doc.settings.mowingInSeason = field;
    save();
    emit("local", [{ path: "settings/mowingInSeason", value: field }]);
  }

  function setAssignee(instanceID, role) {
    var o = doc.overrides[instanceID] || (doc.overrides[instanceID] = {});
    o.assignee = newField(role, o.assignee);
    save();
    emit("local", [{ path: "overrides/" + instanceID + "/assignee", value: o.assignee }]);
  }

  // `extra` (optional, when ticking): { pts, owner } — the points earned and who the chore was
  // assigned to at the time, so lifetime totals don't depend on later template edits.
  function setDone(instanceID, done, by, extra) {
    var o = doc.overrides[instanceID] || (doc.overrides[instanceID] = {});
    o.done = newField(!!done, o.done);
    o.done.by = done ? (by || null) : null;
    o.done.at = done ? now() : null;
    if (done && extra) {
      if (typeof extra.pts === "number") o.done.pts = extra.pts;
      if (extra.owner) o.done.owner = extra.owner;
    }
    save();
    emit("local", [{ path: "overrides/" + instanceID + "/done", value: o.done }]);
  }

  function setOfficeDay(ymd, on) {
    var field = newField(!!on, doc.officeDays[ymd]);
    doc.officeDays[ymd] = field;
    save();
    emit("local", [{ path: "officeDays/" + ymd, value: field }]);
  }

  // --- changing the plan -------------------------------------------------
  // Changing a chore neither breaks a streak nor mends one. A new chore shows from the day it is added (`startsOn`,
  // yyyymmdd), but streaks ask for it, or for the more that an edit asks, only from the next day (`since`): changed
  // late in the evening, it could not be done in time. What the chore had asked for until then and was not done is
  // written down in `missed`. A chore that is removed or made a bonus one no longer counts, and nor does what was
  // missed of it. See Game.streak.

  // Every core day a template asks of someone over a year of weeks, which covers every cadence and rotation: as it is,
  // and again with every day an office day, which looks at the time and the category too.
  function coreDays(tpl) {
    var Logic = RooHQ.Logic, out = {}, first = Logic.mondayStart(today());
    if (!tpl || !tpl.core) return out;
    for (var w = 1; w <= 52; w++) {
      var monday = Logic.addWeeks(first, w), week = Logic.generateWeek(monday, null, [tpl]);
      [week, Logic.applyOfficeDays(week, monday, function () { return true; }, function () { return false; })].forEach(function (list, office) {
        list.forEach(function (c) {
          (c.assignee === "both" ? RooHQ.Game.PEOPLE : [c.assignee]).forEach(function (p) { out[[office, w, c.dayIndex, p].join("|")] = true; });
        });
      });
    }
    return out;
  }

  // Marks `v`, the chore or the edit about to be saved, with what streaks go by. `was` is the chore as it has been
  // until now (null for a new one) and `is` as it will be (null for one being removed).
  function countFrom(v, is, was, key) {
    var before = coreDays(was), after = coreDays(is);
    function extra(a, b) { return Object.keys(a).some(function (k) { return !b[k]; }); }
    var more = extra(after, before);
    if (!more && !extra(before, after)) return;
    var from = was && withSeason(was), missed = from && is ? missedOf(from, is, key) : null;
    if (more) v.since = tomorrowStamp(); else if (from.since) v.since = from.since;
    v.missed = missed || false;
  }

  // The core jobs of one chore in one week: { id, day, who: ["me", "anna"] }.
  function askedIn(monday, tpl, key) {
    var Logic = RooHQ.Logic, one = {};
    for (var k in tpl) { if (tpl.hasOwnProperty(k)) one[k] = tpl[k]; }
    one.key = key;
    var week = Logic.applyOfficeDays(Logic.generateWeek(monday, null, [one]), monday, isOfficeDay, hasAssigneeOverride);
    return Logic.applyHolidays(week, monday, isHoliday, isDone).filter(function (c) {
      return c.core && !Logic.isHiddenSeasonal(c, mowingInSeason());
    }).map(function (c) {
      var who = assigneeFor(c);
      return { id: c.instanceID, day: RooHQ.Game.dayOf(c.instanceID), who: who === "both" ? RooHQ.Game.PEOPLE : [who] };
    });
  }

  // What `was` has asked of each person and was not done, as { me: [instance ids], anna: [...] }, or null. Today is
  // not over, so of today only what the chore still asks once it is changed to `is`. A streak ends at the latest one
  // and a day can still be ticked afterwards, so the last few are kept.
  var MISSED_MAX = 5;
  function missedOf(was, is, key) {
    var Logic = RooHQ.Logic, Game = RooHQ.Game, day = todayStamp(), monday = Logic.mondayStart(today()), still = {}, out = { me: [], anna: [] };
    if (!was.core || !is.core) return null;
    askedIn(monday, is, key).forEach(function (a) { a.who.forEach(function (p) { still[a.id + "|" + p] = true; }); });
    function add(id, on, p) { if (!isDone(id) && (on < day || still[id + "|" + p])) out[p].push(id); }
    for (; Game.started(Logic.stamp(Logic.dateForDayIndex(monday, 6))); monday = Logic.addWeeks(monday, -1)) {
      askedIn(monday, was, key).forEach(function (a) {
        if (a.day > day || !Game.started(a.day) || (was.since && a.day < was.since)) return;
        a.who.forEach(function (p) { add(a.id, a.day, p); });
      });
    }
    Game.PEOPLE.forEach(function (p) {
      missedIn(was, p).forEach(function (id) { add(id, Game.dayOf(id), p); });
      // The ids of one chore sort by day.
      out[p] = out[p].sort().reverse().filter(function (id, i, all) { return id !== all[i - 1]; }).slice(0, MISSED_MAX);
    });
    return out.me.length || out.anna.length ? out : null;
  }

  // What one chore has written down as missed by a person. Firebase may give the list back as an object.
  function missedIn(tpl, person) {
    var list = tpl.missed && tpl.missed[person];
    if (!list || typeof list !== "object") return [];
    return Object.keys(list).map(function (k) { return list[k]; }).filter(function (id) { return /^\d{8}\|.+\|[0-6]$/.test(id); });
  }

  // The same for every core chore in the plan, for Game.streak.
  function missedBy(person) {
    return getCustomTemplates().concat(effectiveBaseTemplates()).filter(function (t) {
      return t.core && !RooHQ.Logic.isHiddenSeasonal(t, mowingInSeason());
    }).reduce(function (all, t) { return all.concat(missedIn(t, person)); }, []);
  }

  // Seasonal chores also count only from when they were last shown again.
  function withSeason(tpl) {
    var since = doc.settings.mowingInSeason.since;
    if (!tpl.seasonal || !since || String(tpl.since || "") >= since) return tpl;
    var m = {};
    for (var k in tpl) { if (tpl.hasOwnProperty(k)) m[k] = tpl[k]; }
    m.since = since;
    m.missed = null;
    return m;
  }

  // --- custom chores (user-created, shared) ------------------------------

  // Active custom templates as plain template objects (with their key), deleted ones omitted.
  function getCustomTemplates() {
    var out = [];
    Object.keys(doc.customTemplates).forEach(function (key) {
      var f = doc.customTemplates[key];
      if (f && f.v) {
        var tpl = {};
        for (var k in f.v) { if (f.v.hasOwnProperty(k)) tpl[k] = f.v[k]; }
        tpl.key = key;
        tpl.locked = false;
        tpl.swappable = true;
        out.push(withSeason(tpl));
      }
    });
    return out;
  }

  function getCustomTemplate(key) {
    var f = doc.customTemplates[key];
    return f && f.v ? f.v : null;
  }

  // Adds a chore, or replaces one. `tpl` need not carry what streaks go by: that is kept, or set here.
  function setCustomTemplate(key, tpl) {
    if (!tpl) return deleteCustomTemplate(key);
    var was = getCustomTemplate(key), v = {};
    for (var k in tpl) { if (tpl.hasOwnProperty(k)) v[k] = tpl[k]; }
    if (was) RooHQ.Merge.STREAK_FIELDS.forEach(function (d) { if (v[d] === undefined && was[d] !== undefined) v[d] = was[d]; });
    if (!was && !v.startsOn) v.startsOn = todayStamp();
    countFrom(v, v, was, key);
    var field = newField(v, doc.customTemplates[key]);
    doc.customTemplates[key] = field;
    save();
    emit("local", [{ path: "customTemplates/" + key, value: field }]);
  }

  function deleteCustomTemplate(key) {
    var field = newField(null, doc.customTemplates[key]);   // tombstone so the delete syncs
    doc.customTemplates[key] = field;
    save();
    emit("local", [{ path: "customTemplates/" + key, value: field }]);
  }

  // --- editing / removing the BUILT-IN (seed) chores ---------------------
  // An edit is a patch of changed fields (or { deleted:true }). All synced.

  function getTemplateEdit(key) {
    var f = doc.templateEdits[key];
    return f && f.v ? f.v : null;
  }

  // One seed template with its edit applied, or null when it was removed.
  function withEdit(t, e) {
    if (!t || (e && e.deleted)) return null;
    if (!e) return t;
    var m = {};
    for (var k in t) { if (t.hasOwnProperty(k)) m[k] = t[k]; }
    ["title", "category", "cadence", "dayIndex", "timeOfDay", "defaultAssignee", "notes", "slot",
     "minutes", "core", "time", "days", "since", "missed"].forEach(function (f) {
      if (e[f] !== undefined) m[f] = e[f];
    });
    if (e.defaultAssignee !== undefined) m.rotation = undefined; // manual owner overrides the rotation
    if (e.title !== undefined) m.binColour = false;              // a typed title replaces the bin colour title
    return m;
  }

  // The seed templates with edits applied and removed ones dropped.
  function effectiveBaseTemplates() {
    var out = [];
    RooHQ.Seed.TEMPLATES.forEach(function (t) {
      var m = withEdit(t, getTemplateEdit(t.key));
      if (m) out.push(withSeason(m));
    });
    return out;
  }
  function seedTemplate(key) { return RooHQ.Seed.TEMPLATES.filter(function (t) { return t.key === key; })[0] || null; }

  // Effective template for a key (seed-with-edits or custom).
  function getEffectiveTemplate(key) {
    if (key.indexOf("custom-") === 0) return getCustomTemplate(key);
    var arr = effectiveBaseTemplates();
    for (var i = 0; i < arr.length; i++) { if (arr[i].key === key) return arr[i]; }
    return seedTemplate(key);
  }

  // Merge `patch` into the stored edit for a seed key (cumulative).
  function setTemplateEdit(key, patch) {
    var prev = getTemplateEdit(key) || {}, seed = seedTemplate(key);
    var merged = {};
    for (var a in prev) { if (prev.hasOwnProperty(a)) merged[a] = prev[a]; }
    for (var b in patch) { if (patch.hasOwnProperty(b)) merged[b] = patch[b]; }
    countFrom(merged, withEdit(seed, merged), withEdit(seed, prev), key);
    var field = newField(merged, doc.templateEdits[key]);
    doc.templateEdits[key] = field;
    save();
    emit("local", [{ path: "templateEdits/" + key, value: field }]);
  }

  function removeTemplate(key) {
    setTemplateEdit(key, { deleted: true });
  }

  // Bring back any built-in chores that were removed (keeps other edits). Returns count.
  function restoreRemovedTemplates() {
    var patches = [];
    Object.keys(doc.templateEdits).forEach(function (key) {
      var f = doc.templateEdits[key];
      if (f && f.v && f.v.deleted) {
        var v = {};
        for (var k in f.v) { if (f.v.hasOwnProperty(k) && k !== "deleted") v[k] = f.v[k]; }
        countFrom(v, withEdit(seedTemplate(key), v), null, key);
        doc.templateEdits[key] = newField(v, f);
        patches.push({ path: "templateEdits/" + key, value: doc.templateEdits[key] });
      }
    });
    if (patches.length) { save(); emit("local", patches); }
    return patches.length;
  }

  // --- this phone (local only) -------------------------------------------

  function phoneRole() {
    try {
      var r = localStorage.getItem(PHONE_KEY);
      return (r === "me" || r === "anna") ? r : null;
    } catch (e) { return null; }
  }

  function setPhoneRole(role) {
    try { localStorage.setItem(PHONE_KEY, role); } catch (e) {}
    emit("phone", []);
  }

  // --- rewards (synced) ---------------------------------------------------

  function getRewards() {
    return RooHQ.Game.effectiveRewards(RooHQ.Seed.REWARDS, doc.rewards);
  }

  function setReward(key, reward) {
    var patches = keepTeamGoal(key, reward), field = newField(reward, doc.rewards[key]);
    doc.rewards[key] = field;
    save();
    emit("local", patches.concat({ path: "rewards/" + key, value: field }));
  }

  function deleteReward(key) { setReward(key, null); }   // null is a tombstone, so the delete syncs

  // Team rewards take turns by week, so a longer or shorter list would change the one being played for now. Before
  // one is added or removed, this week's is written down. It gets the lowest time there is, so a choice someone
  // really made, on either phone, still wins over it.
  function keepTeamGoal(key, reward) {
    var Logic = RooHQ.Logic, teams = getRewards().filter(function (r) { return r.kind === "team"; });
    var listed = teams.some(function (r) { return r.key === key; });
    if (listed === !!(reward && reward.kind === "team")) return [];
    var monday = Logic.mondayStart(today()), week = Logic.stamp(monday), was = doc.teamGoals[week];
    var goal = RooHQ.Game.teamGoalFor(teams, teamGoalKey(week), Logic.weekIndex(monday));
    if (!goal || goal.key === key || goal.key === teamGoalKey(week)) return [];
    doc.teamGoals[week] = { v: goal.key, ts: was ? was.ts + 1 : 1 };
    return [{ path: "teamGoals/" + week, value: doc.teamGoals[week] }];
  }

  function teamGoalKey(weekStamp) {
    var f = doc.teamGoals[weekStamp];
    return f && f.v ? f.v : null;
  }

  function setTeamGoal(weekStamp, key) {
    var field = newField(key, doc.teamGoals[weekStamp]);
    doc.teamGoals[weekStamp] = field;
    save();
    emit("local", [{ path: "teamGoals/" + weekStamp, value: field }]);
  }

  function getRedemptions() {
    return RooHQ.Game.redemptionList(doc.redemptions);
  }

  function writeRedemption(id, rec) {
    var field = newField(rec, doc.redemptions[id]);
    doc.redemptions[id] = field;
    save();
    emit("local", [{ path: "redemptions/" + id, value: field }]);
  }

  function redeem(who, reward) {
    var id = "r-" + now() + "-" + Math.floor(Math.random() * 1e6).toString(36);
    var rec = { who: who, key: reward.key, title: reward.title, cost: reward.cost, at: now(), fulfilled: false };
    writeRedemption(id, rec);
    return id;
  }

  function setRedemptionFulfilled(id, on) {
    var f = doc.redemptions[id];
    if (!f || !f.v) return;
    var rec = {};
    for (var k in f.v) { if (f.v.hasOwnProperty(k)) rec[k] = f.v[k]; }
    rec.fulfilled = !!on;
    rec.fulfilledAt = on ? now() : null;
    writeRedemption(id, rec);
  }

  function cancelRedemption(id) {
    writeRedemption(id, null);                   // tombstone: the points come back
  }

  // --- shopping list (synced) ---------------------------------------------

  var SHOP_MAX = 120; // letters in one item
  function shopText(text) {
    return String(text === null || text === undefined ? "" : text).replace(/\s+/g, " ").trim().slice(0, SHOP_MAX).trim();
  }
  function sameItem(a, b) { return a.toLowerCase() === b.toLowerCase(); }

  // Every item: things to buy in the order they were added, then what has been bought, newest first.
  function getShopping() {
    var out = [];
    Object.keys(doc.shopping).forEach(function (id) {
      var v = doc.shopping[id] && doc.shopping[id].v, text = v && typeof v === "object" ? shopText(v.text) : "";
      if (!text) return;
      var b = doc.bought[id] && doc.bought[id].v;
      out.push({ id: id, text: text, at: Number(v.at) || 0, by: v.by || null,
                 done: !!b, doneAt: Number(b && b.at) || 0, doneBy: (b && b.by) || null });
    });
    return out.sort(function (a, b) {
      if (a.done !== b.done) return a.done ? 1 : -1;
      return (a.done ? b.doneAt - a.doneAt : a.at - b.at) || (a.id < b.id ? -1 : 1);
    });
  }

  function writeFields(changes, section) {
    section = section || "shopping";
    var patches = Object.keys(changes).map(function (id) {
      var field = newField(changes[id], doc[section][id]);
      doc[section][id] = field;
      return { path: section + "/" + id, value: field };
    });
    if (!patches.length) return;
    save();
    emit("local", patches);
  }
  function shopItem(id) { return getShopping().filter(function (i) { return i.id === id; })[0]; }

  // A bought item goes back on the list as a new one. If the other phone clears what was bought
  // before it has caught up, only the old one goes.
  function putOnList(text, at, by, old) {
    var id = "s-" + now() + "-" + Math.floor(Math.random() * 1e9).toString(36), change = {};
    change[id] = { text: text, at: at, by: by || null };
    if (old) change[old.id] = null;
    writeFields(change);
    return id;
  }

  // Adds one item. The same item twice is not added again, and one bought before goes back on the list.
  // Returns { id, text, was: "new" | "there" | "bought" }, or null when there is nothing to add.
  function addShopping(text, by) {
    var clean = shopText(text), last = 0, old = null;
    if (!clean) return null;
    getShopping().forEach(function (i) {
      if (i.at > last) last = i.at;
      if (sameItem(i.text, clean) && (!old || (old.done && !i.done))) old = i;
    });
    if (old && !old.done) return { id: old.id, text: old.text, was: "there" };
    // Always at the end of the list.
    return { id: putOnList(clean, Math.max(now(), last + 1), by, old), text: clean, was: old ? "bought" : "new" };
  }

  function setShoppingDone(id, done, by) {
    var i = shopItem(id), change = {};
    if (!i || i.done === !!done) return false;
    if (!done) { putOnList(i.text, i.at, by, i); return true; }
    change[id] = { by: by || null, at: now() };
    writeFields(change, "bought");
    return true;
  }

  // Clearing the words removes the item, as in Reminders.
  function renameShopping(id, text) {
    var clean = shopText(text), i = shopItem(id), change = {};
    if (!i || i.text === clean) return false;
    change[id] = clean ? { text: clean, at: i.at, by: i.by } : null;
    writeFields(change);
    return true;
  }

  function removeShopping(ids) {
    var gone = {};                               // tombstones, so the removal syncs
    ids.forEach(function (id) { if (doc.shopping[id] && doc.shopping[id].v) gone[id] = null; });
    writeFields(gone);
    return Object.keys(gone).length;
  }

  // Takes a removal back. `items` is [{ id, v }], each with the value it had in the doc before it was removed.
  function restoreShopping(items) {
    var back = {};
    items.forEach(function (i) { if (i.v && doc.shopping[i.id] && !doc.shopping[i.id].v) back[i.id] = i.v; });
    writeFields(back);
    return Object.keys(back).length;
  }

  // --- one-off jobs (synced) ---------------------------------------------
  // Done once, on or by a date if it has one. Like the shopping list, the words and the tick are kept
  // apart, so one phone can tick a job while the other changes it.

  var ONEOFF_MAX = 120, ONEOFF_NOTE_MAX = 300;
  function oneoffMinutes(m) {
    m = Number(m);
    return m > 0 ? Math.max(1, Math.min(600, Math.round(m))) : RooHQ.Seed.DEFAULT_MINUTES;
  }
  function oneoffWho(w) { return w === "me" || w === "anna" ? w : "both"; }
  function cleanWords(text, max) {
    return String(typeof text === "string" || typeof text === "number" ? text : "").replace(/\s+/g, " ").trim().slice(0, max).trim();
  }

  // Every one-off job that has not been removed, soonest date first, then those with no date, each in the order added.
  function getOneoffs() {
    var Logic = RooHQ.Logic, out = [];
    Object.keys(doc.oneoffs).forEach(function (id) {
      var v = doc.oneoffs[id] && doc.oneoffs[id].v, title = v && typeof v === "object" ? cleanWords(v.title, ONEOFF_MAX) : "";
      if (!title) return;
      var d = doc.oneoffDone[id] && doc.oneoffDone[id].v;
      if (!d || typeof d !== "object") d = null;
      var minutes = oneoffMinutes(v.minutes);
      out.push({
        id: id, title: title, due: Logic.validIsoDay(v.due), who: oneoffWho(v.who), minutes: minutes, pts: RooHQ.Game.points(minutes),
        notes: cleanWords(v.notes, ONEOFF_NOTE_MAX) || null, at: Number(v.at) || 0, by: v.by || null,
        done: !!d, doneBy: (d && d.by) || null, doneAt: Number(d && d.at) || 0,
        doneDay: d ? (Logic.validIsoDay(d.day) || Logic.isoDay(new Date(Number(d.at) || 0))) : null
      });
    });
    return out.sort(function (a, b) {
      if (a.due !== b.due) return !a.due ? 1 : !b.due ? -1 : a.due < b.due ? -1 : 1;
      return (a.at - b.at) || (a.id < b.id ? -1 : 1);
    });
  }
  function oneoff(id) { return getOneoffs().filter(function (j) { return j.id === id; })[0] || null; }

  // The saved form of a job: `job` holds the fields to set, `was` the job as it stands (when changing one).
  function oneoffRecord(job, was, by) {
    was = was || {};
    function pick(k) { return job[k] !== undefined ? job[k] : was[k]; }
    var title = cleanWords(pick("title"), ONEOFF_MAX);
    if (!title) return null;
    return { title: title, due: RooHQ.Logic.validIsoDay(pick("due")), who: oneoffWho(pick("who")), minutes: oneoffMinutes(pick("minutes")),
             notes: cleanWords(pick("notes"), ONEOFF_NOTE_MAX) || null, at: was.at || now(), by: was.at ? (was.by || null) : (by || null) };
  }

  // Adds a job: { title, due ("YYYY-MM-DD" or none), who ("me" | "anna" | "both"), minutes, notes }.
  // Returns its id, or null when it has no title.
  function addOneoff(job, by) {
    var rec = oneoffRecord(job || {}, null, by), change = {}, last = 0;
    if (!rec) return null;
    getOneoffs().forEach(function (j) { if (j.at > last) last = j.at; });
    rec.at = Math.max(rec.at, last + 1);         // several added at once keep the order they were given in
    var id = "o-" + now() + "-" + Math.floor(Math.random() * 1e9).toString(36);
    change[id] = rec;
    writeFields(change, "oneoffs");
    return id;
  }

  // Changes the fields given in `patch` (a due or notes of null clears it). Clearing the title is refused.
  function changeOneoff(id, patch) {
    var j = oneoff(id), change = {};
    if (!j) return false;
    var rec = oneoffRecord(patch || {}, j);
    if (!rec || JSON.stringify(rec) === JSON.stringify(oneoffRecord({}, j))) return false;
    change[id] = rec;
    writeFields(change, "oneoffs");
    return true;
  }

  // The tick is left as it is, so points already earned stay.
  function removeOneoff(id) {
    var change = {};
    if (!oneoff(id)) return false;
    change[id] = null;                           // tombstone, so the removal syncs
    writeFields(change, "oneoffs");
    return true;
  }

  // Ticks or unticks a job for `by`, with the points it is worth now. `day` ("YYYY-MM-DD") is the day it was
  // done, today if not given: the job then shows on that day, and its points count in that week.
  function setOneoffDone(id, done, by, day) {
    var j = oneoff(id), change = {};
    if (!j || j.done === !!done) return false;
    change[id] = done ? { by: by || null, at: now(), pts: j.pts, owner: j.who, day: RooHQ.Logic.validIsoDay(day) || RooHQ.Logic.isoDay(today()) } : null;
    writeFields(change, "oneoffDone");
    return true;
  }

  // --- holiday days (synced) ---------------------------------------------
  // A day with no house jobs: only Roo's care and one-off jobs show. Either phone can mark one, with a short name.

  var HOLIDAY_NAME_MAX = 40;

  // { day, name, by, at } when "YYYY-MM-DD" is a holiday, otherwise null.
  function getHoliday(day) {
    var f = doc.holidays[day], v = f && f.v;
    if (!v || typeof v !== "object" || !RooHQ.Logic.validIsoDay(day)) return null;
    return { day: day, name: cleanWords(v.name, HOLIDAY_NAME_MAX) || null, by: v.by === "me" || v.by === "anna" ? v.by : null, at: Number(v.at) || 0 };
  }
  function isHoliday(day) { return !!getHoliday(day); }

  // Marks a day as a holiday, or takes the mark off. With `on`, a new `name` replaces the old one (empty for none).
  // Returns false when the date is not real or nothing would change.
  function setHoliday(day, on, by, name) {
    day = RooHQ.Logic.validIsoDay(day);
    if (!day) return false;
    var was = getHoliday(day), change = {};
    if (!on) {
      if (!was) return false;
      change[day] = null;                        // tombstone, so taking it off syncs
    } else {
      var clean = cleanWords(name, HOLIDAY_NAME_MAX) || null;
      if (was && was.name === clean) return false;
      change[day] = { by: was ? was.by : (by || null), at: was ? was.at : now(), name: clean };
    }
    writeFields(change, "holidays");
    return true;
  }

  // --- merge (remote) ----------------------------------------------------

  // Merge an incoming remote doc (delegates to the pure Merge engine).
  // `announce` flags incremental changes that the UI may surface as a toast.
  // Returns the list of changes that were applied.
  function mergeRemote(remote, announce) {
    var changes = RooHQ.Merge.mergeDocInto(doc, remote);
    if (changes.length) {
      save();
      emit("remote", [], { announce: !!announce, changes: changes });
    }
    return changes;
  }

  // Takes in the plan another window on this device has just saved. One with no changes in it at all is a reset.
  function takeSaved(text) {
    var d;
    try { d = normalize(JSON.parse(text)); } catch (e) { return; }
    if (Object.keys(RooHQ.Merge.newerFields(d, {})).length) { mergeRemote(d, false); return; }
    doc = d;
    emit("remote", [], { announce: false, changes: [] });
  }

  // --- backup / reset ----------------------------------------------------

  function exportJSON() {
    return JSON.stringify({ app: "Life HQ", exportedAt: new Date().toISOString(), doc: doc }, null, 2);
  }

  function importJSON(text) {
    var parsed = JSON.parse(text);
    var incoming = parsed && parsed.doc ? parsed.doc : parsed;
    mergeRemote(incoming, false);
    // Refresh the UI and push the merged plan up to the cloud (whole doc as local patches).
    emit("local", docAsPatches());
    return true;
  }

  function reset() {
    doc = emptyDoc();
    save();
    emit("local", docAsPatches());
  }

  // Whole doc expressed as RTDB paths (used by import and first cloud push).
  function docAsPatches() {
    var patches = [];
    ["meName", "annaName", "mowingInSeason"].forEach(function (k) {
      patches.push({ path: "settings/" + k, value: doc.settings[k] });
    });
    Object.keys(doc.overrides).forEach(function (id) {
      var o = doc.overrides[id];
      if (o.assignee) patches.push({ path: "overrides/" + id + "/assignee", value: o.assignee });
      if (o.done) patches.push({ path: "overrides/" + id + "/done", value: o.done });
    });
    ["officeDays"].concat(RooHQ.Merge.FIELD_SECTIONS).forEach(function (section) {
      Object.keys(doc[section] || {}).forEach(function (key) {
        patches.push({ path: section + "/" + key, value: doc[section][key] });
      });
    });
    return patches;
  }

  function getDoc() { return doc; }
  function onChange(fn) { listeners.push(fn); }

  RooHQ.Store = {
    DOC_KEY: LS_KEY,
    setToday: setToday,
    load: load,
    save: save,
    name: name,
    mowingInSeason: mowingInSeason,
    assigneeFor: assigneeFor,
    hasAssigneeOverride: hasAssigneeOverride,
    isDone: isDone,
    missedBy: missedBy,
    doneInfo: doneInfo,
    isOfficeDay: isOfficeDay,
    setName: setName,
    setMowingInSeason: setMowingInSeason,
    setAssignee: setAssignee,
    setDone: setDone,
    setOfficeDay: setOfficeDay,
    getCustomTemplates: getCustomTemplates,
    getCustomTemplate: getCustomTemplate,
    setCustomTemplate: setCustomTemplate,
    deleteCustomTemplate: deleteCustomTemplate,
    getTemplateEdit: getTemplateEdit,
    effectiveBaseTemplates: effectiveBaseTemplates,
    getEffectiveTemplate: getEffectiveTemplate,
    setTemplateEdit: setTemplateEdit,
    removeTemplate: removeTemplate,
    restoreRemovedTemplates: restoreRemovedTemplates,
    mergeRemote: mergeRemote,
    takeSaved: takeSaved,
    exportJSON: exportJSON,
    importJSON: importJSON,
    reset: reset,
    docAsPatches: docAsPatches,
    getDoc: getDoc,
    onChange: onChange,
    normalize: normalize,
    phoneRole: phoneRole,
    setPhoneRole: setPhoneRole,
    getRewards: getRewards,
    setReward: setReward,
    deleteReward: deleteReward,
    teamGoalKey: teamGoalKey,
    setTeamGoal: setTeamGoal,
    getRedemptions: getRedemptions,
    redeem: redeem,
    setRedemptionFulfilled: setRedemptionFulfilled,
    cancelRedemption: cancelRedemption,
    getShopping: getShopping,
    addShopping: addShopping,
    setShoppingDone: setShoppingDone,
    renameShopping: renameShopping,
    removeShopping: removeShopping,
    restoreShopping: restoreShopping,
    getOneoffs: getOneoffs,
    addOneoff: addOneoff,
    changeOneoff: changeOneoff,
    removeOneoff: removeOneoff,
    setOneoffDone: setOneoffDone,
    getHoliday: getHoliday,
    isHoliday: isHoliday,
    setHoliday: setHoliday
  };
})(window.RooHQ);
