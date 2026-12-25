/*
 * merge.js — Life HQ
 * The sync engine, as pure functions so it can be unit-tested without Firebase.
 *
 * Every synced field is { v: value, ts: epoch-ms } (the `done` field also carries by/at).
 * Merging keeps whichever copy has the larger timestamp — a simple, robust last-writer-wins
 * per field. Because both phones generate the same base plan, this is all we ever exchange.
 */
window.RooHQ = window.RooHQ || {};

(function (RooHQ) {
  "use strict";

  // Keep whichever field has the larger ts. Returns true if `container[key]` changed.
  function mergeField(container, key, remote) {
    if (!remote || typeof remote.ts !== "number") return false;
    var local = container[key];
    if (!local || typeof local.ts !== "number" || remote.ts > local.ts) {
      container[key] = remote;
      return true;
    }
    return false;
  }

  // What Store writes on a chore for streaks to go by. Nothing missed is written as `missed: false`, because one that
  // is not there at all is put back below.
  var STREAK_FIELDS = ["startsOn", "since", "missed"];

  // A copy of the app from before these were there saves a chore without them, and it would then be judged for days
  // before it was added. They are put back, as a newer field, so the other phones get them too. Two phones may put back
  // different ones at the same moment, so the new time goes by what is put back: the same one then wins on both.
  function keepStreakFields(field, was) {
    var lost = was && field.v ? STREAK_FIELDS.filter(function (k) { return was[k] !== undefined && field.v[k] === undefined; }) : [];
    if (!lost.length) return field;
    var v = {}, n = 0;
    for (var k in field.v) { if (Object.prototype.hasOwnProperty.call(field.v, k)) v[k] = field.v[k]; }
    lost.forEach(function (k) { v[k] = was[k]; });
    JSON.stringify(lost.map(function (k) { return was[k]; })).split("").forEach(function (c) { n = (n * 31 + c.charCodeAt(0)) % 997; });
    return { v: v, ts: field.ts + 1 + n };
  }

  // Merge a remote doc into `local` in place. Returns a list of human-describable changes
  // (used to announce what the other phone just did).
  function mergeDocInto(local, remote) {
    var changes = [];
    if (!remote || typeof remote !== "object") return changes;

    if (remote.settings) {
      ["meName", "annaName", "mowingInSeason"].forEach(function (k) {
        if (mergeField(local.settings, k, remote.settings[k])) {
          changes.push({ kind: k === "mowingInSeason" ? "season" : "name", key: k, value: local.settings[k].v });
        }
      });
    }
    if (remote.overrides) {
      Object.keys(remote.overrides).forEach(function (id) {
        var ro = remote.overrides[id];
        if (!ro) return;
        var lo = local.overrides[id] || (local.overrides[id] = {});
        if (ro.assignee && mergeField(lo, "assignee", ro.assignee)) {
          changes.push({ kind: "assignee", id: id, value: lo.assignee.v });
        }
        if (ro.done && mergeField(lo, "done", ro.done)) {
          changes.push({ kind: "done", id: id, value: lo.done.v, by: lo.done.by });
        }
      });
    }
    if (remote.officeDays) {
      Object.keys(remote.officeDays).forEach(function (ymd) {
        if (mergeField(local.officeDays, ymd, remote.officeDays[ymd])) {
          changes.push({ kind: "office", ymd: ymd, value: local.officeDays[ymd].v });
        }
      });
    }
    if (remote.customTemplates) {
      var lct = local.customTemplates || (local.customTemplates = {});
      Object.keys(remote.customTemplates).forEach(function (key) {
        var had = lct[key] && lct[key].v;
        if (mergeField(lct, key, remote.customTemplates[key])) {
          var f = lct[key] = keepStreakFields(lct[key], had);
          changes.push({ kind: f.v ? "customAdd" : "customRemove", key: key, title: f.v && f.v.title });
        }
      });
    }
    if (remote.templateEdits) {
      var lte = local.templateEdits || (local.templateEdits = {});
      Object.keys(remote.templateEdits).forEach(function (key) {
        if (mergeField(lte, key, remote.templateEdits[key])) {
          var ef = lte[key];
          var del = ef.v && ef.v.deleted;
          changes.push({ kind: del ? "templateRemove" : "templateEdit", key: key, title: ef.v && ef.v.title });
        }
      });
    }
    // --- game layer (newer clients only; older ones ignore these sections) ---
    if (remote.rewards) {
      var lrw = local.rewards || (local.rewards = {});
      Object.keys(remote.rewards).forEach(function (key) {
        if (mergeField(lrw, key, remote.rewards[key])) {
          var rf = lrw[key];
          changes.push({ kind: rf.v ? "rewardEdit" : "rewardRemove", key: key, title: rf.v && rf.v.title });
        }
      });
    }
    if (remote.teamGoals) {
      var ltg = local.teamGoals || (local.teamGoals = {});
      Object.keys(remote.teamGoals).forEach(function (wk) {
        if (mergeField(ltg, wk, remote.teamGoals[wk])) {
          changes.push({ kind: "teamGoal", week: wk, value: ltg[wk].v });
        }
      });
    }
    if (remote.redemptions) {
      var lrd = local.redemptions || (local.redemptions = {});
      Object.keys(remote.redemptions).forEach(function (id) {
        var prev = lrd[id] && lrd[id].v;
        if (mergeField(lrd, id, remote.redemptions[id])) {
          var cur = lrd[id].v;
          var kind = "redeemUpdate";
          if (cur && !prev) kind = "redeem";
          else if (!cur && prev) kind = "redeemCancel";
          else if (cur && prev && !!cur.fulfilled !== !!prev.fulfilled) kind = "redeemFulfilled";
          var rec = cur || prev || {};
          changes.push({ kind: kind, id: id, who: rec.who, title: rec.title, value: !!(cur && cur.fulfilled) });
        }
      });
    }
    if (remote.shopping) {
      var lsh = local.shopping || (local.shopping = {});
      Object.keys(remote.shopping).forEach(function (id) {
        var was = lsh[id] && lsh[id].v, had = local.bought && local.bought[id] && local.bought[id].v;
        if (mergeField(lsh, id, remote.shopping[id])) {
          var is = lsh[id].v;
          // Tidying away something already bought is not news.
          changes.push({ kind: is ? (was ? "shopEdit" : "shopAdd") : (had || !was ? "shopClear" : "shopRemove"),
                         id: id, title: (is || was || {}).text, by: is && is.by });
        }
      });
    }
    if (remote.bought) {
      var lbo = local.bought || (local.bought = {});
      Object.keys(remote.bought).forEach(function (id) {
        if (mergeField(lbo, id, remote.bought[id])) {
          var it = local.shopping && local.shopping[id] && local.shopping[id].v, b = lbo[id].v;
          changes.push({ kind: it && b ? "shopBought" : "shopClear", id: id, title: (it || {}).text, by: b && b.by });
        }
      });
    }
    // One-off jobs: the words in `oneoffs` and the tick in `oneoffDone`, like the shopping list.
    if (remote.oneoffs) {
      var loo = local.oneoffs || (local.oneoffs = {});
      Object.keys(remote.oneoffs).forEach(function (id) {
        var was = loo[id] && loo[id].v;
        if (mergeField(loo, id, remote.oneoffs[id])) {
          var is = loo[id].v;
          changes.push({ kind: is ? (was ? "oneoffEdit" : "oneoffAdd") : "oneoffRemove", id: id, title: (is || was || {}).title, by: is && is.by });
        }
      });
    }
    if (remote.oneoffDone) {
      var lod = local.oneoffDone || (local.oneoffDone = {});
      Object.keys(remote.oneoffDone).forEach(function (id) {
        if (mergeField(lod, id, remote.oneoffDone[id])) {
          var job = local.oneoffs && local.oneoffs[id] && local.oneoffs[id].v, d = lod[id].v;
          changes.push({ kind: "oneoffDone", id: id, value: !!d, title: (job || {}).title, by: d && d.by });
        }
      });
    }
    // Holiday days: "YYYY-MM-DD" -> { by, at, name } while it is one, null once it is not.
    if (remote.holidays) {
      var lho = local.holidays || (local.holidays = {});
      Object.keys(remote.holidays).forEach(function (day) {
        if (mergeField(lho, day, remote.holidays[day])) {
          var h = lho[day].v;
          changes.push({ kind: "holiday", day: day, value: !!h, name: (h && h.name) || null, by: h && h.by });
        }
      });
    }
    return changes;
  }

  // Map-of-fields sections pushed with the same newest-wins rule.
  var FIELD_SECTIONS = ["customTemplates", "templateEdits", "rewards", "teamGoals", "redemptions", "shopping", "bought", "oneoffs", "oneoffDone", "holidays"];

  // Whether to send `lf`, a field here. One with no time on it is damaged: it is not sent, and is replaced if it is
  // the shared one.
  function newer(lf, rf) { return typeof lf.ts === "number" && (!rf || typeof rf.ts !== "number" || lf.ts > rf.ts) && namesFit(lf); }

  // Firebase refuses a whole update for one name it cannot use, however deep. The app makes none, but a damaged backup
  // may hold one.
  function sendable(name) { return !!name && !/[.#$\[\]\/\u0000-\u001f\u007f]/.test(name); }
  function namesFit(v) { return !v || typeof v !== "object" || Object.keys(v).every(function (k) { return sendable(k) && namesFit(v[k]); }); }

  // Fields where `local` is strictly newer than `remote` — i.e. what we should push up.
  // Returns an RTDB update map { "path/to/field": fieldObject }.
  function newerFields(local, remote) {
    remote = remote || {};
    var up = {};

    var rs = remote.settings || {};
    ["meName", "annaName", "mowingInSeason"].forEach(function (k) {
      var lf = local.settings[k];
      var rf = rs[k];
      if (lf && lf.ts > 0 && newer(lf, rf)) up["settings/" + k] = lf;
    });

    var ro = remote.overrides || {};
    Object.keys(local.overrides).filter(sendable).forEach(function (id) {
      var lo = local.overrides[id];
      var r = ro[id] || {};
      if (lo.assignee && newer(lo.assignee, r.assignee)) up["overrides/" + id + "/assignee"] = lo.assignee;
      if (lo.done && newer(lo.done, r.done)) up["overrides/" + id + "/done"] = lo.done;
    });

    var rod = remote.officeDays || {};
    Object.keys(local.officeDays).filter(sendable).forEach(function (ymd) {
      var lf = local.officeDays[ymd];
      if (lf && newer(lf, rod[ymd])) up["officeDays/" + ymd] = lf;
    });

    FIELD_SECTIONS.forEach(function (section) {
      var rsec = remote[section] || {};
      var lsec = local[section] || {};
      Object.keys(lsec).filter(sendable).forEach(function (key) {
        var lf = lsec[key];
        if (lf && newer(lf, rsec[key])) up[section + "/" + key] = lf;
      });
    });

    return up;
  }

  RooHQ.Merge = {
    mergeField: mergeField,
    mergeDocInto: mergeDocInto,
    newerFields: newerFields,
    STREAK_FIELDS: STREAK_FIELDS,
    FIELD_SECTIONS: FIELD_SECTIONS
  };
})(window.RooHQ);
