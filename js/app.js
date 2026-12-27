/*
 * app.js — Life HQ
 * Rendering + interactions: the weekly view, one-tap swapping, completion, week navigation,
 * the scoreboard and rewards, settings, backup. Talks to Store (state), Game (scoring) and
 * Sync (cloud). Re-renders on any state change.
 */
window.RooHQ = window.RooHQ || {};

(function (RooHQ) {
  "use strict";
  var Seed = RooHQ.Seed, Logic = RooHQ.Logic, Store = RooHQ.Store, Sync = RooHQ.Sync, Game = RooHQ.Game;
  // As in store.js, for opening once with some files of version 24.
  var personOf = Logic.person || function (role) { return role === "me" || role === "anna" ? role : "both"; };

  var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  var BONUS_KEY = "roohq.ui.bonusOpen";   // local only: which days have "Bonus jobs" expanded
  var currentMonday;       // the week on screen
  var realWeek = null;     // the stamp of the week it really was at the last draw
  var shownDay = null;     // and of the day
  var choreMap = {};       // instanceID -> chore (current week)
  var oneoffMap = {};      // one-off job id -> job, as shown in the week on screen
  var lastStamp = null;    // to decide when to refocus "today"
  var opened = false;      // first render done
  var currentFilter = "all"; // all | me | anna
  var els = {};

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function colorVar(role) { return "var(--" + personOf(role) + ")"; }
  function initialOf(name, fallback) {
    var t = (name || "").trim();
    return t ? t.charAt(0).toUpperCase() : fallback;
  }
  function plural(n, word) { return n + " " + word + (n === 1 ? "" : "s"); }

  // ---------- init ----------
  function init() {
    setTimeout(keepUpToDate, 0);   // first, so a fault further down can still be put right by a new version
    // Always open on today rather than wherever the page was last scrolled.
    try { if ("scrollRestoration" in history) history.scrollRestoration = "manual"; } catch (e) {}
    Store.load();
    followClock();
    cacheEls();
    wireTopbar();
    wireSettings();
    wireChoreForm();
    wireRewards();
    wireShopping();
    wireOneoffForm();
    wireHolidayForm();
    wireWhoSheet();

    Store.onChange(function (ev) {
      if (ev && ev.source === "notSaved") {
        toast("This device's storage is full, so changes may not be kept here.", 6000);
        return;
      }
      redraw();
      if (ev && ev.source === "remote" && ev.announce) {
        var msg = describeChanges(ev.changes);
        if (msg) toast(msg);
      }
    });

    redraw();
    if (!Store.phoneRole()) openWhoSheet();
    window.addEventListener("resize", measureTopbar);
    // Phones keep the app open in the background, so catch up with the clock on return, and once a minute.
    document.addEventListener("visibilitychange", function () { if (!document.hidden) cameBack(); });
    setInterval(function () { if (!document.hidden) redraw(); }, 60000);
    // The same app open in another window on this device has saved something.
    window.addEventListener("storage", function (e) {
      if (e.key === Store.DOC_KEY && e.newValue) Store.takeSaved(e.newValue);
    });

    // Last, so nothing about the connection can stop the app from opening.
    Sync.init({ onStatus: onSyncStatus });
    Sync.autoConnect();
  }

  function redraw() {
    render();
    if (!els.rewardsSheet.hidden) renderRewards();
    renderShopping();
  }

  // When a new week starts, move on to it, unless another week was being looked at.
  function followClock() {
    var monday = Logic.mondayStart(new Date()), week = Logic.stamp(monday);
    if (week === realWeek) return;
    if (!currentMonday || Logic.stamp(currentMonday) === realWeek) currentMonday = monday;
    realWeek = week;
  }

  function cameBack() {
    var newDay = shownDay !== Logic.stamp(new Date());
    if (newDay && !openSheet()) lastStamp = null;   // open on today again
    redraw();
    touched = false;
    checkForNew();
  }

  function openSheet() { return document.querySelector(".sheet:not([hidden])"); }

  function cacheEls() {
    ["days", "weekRange", "weekSub", "rooDay", "scoreboard", "scoreLine",
     "filterRow", "prevWeek", "nextWeek", "weekLabelBtn", "settingsBtn", "syncChip", "syncLabel",
     "settingsSheet", "meName", "annaName", "meAvatar", "annaAvatar", "seasonToggle", "phoneRoleRow",
     "householdCode", "connectBtn", "disconnectBtn", "randomCodeBtn", "syncStatus", "firebaseHint",
     "exportBtn", "importBtn", "importFile", "resetBtn", "rulesList", "gymMe", "toast",
     "addChoreBtn", "choreSheet", "choreSheetTitle", "choreTitle", "choreCategory", "choreSchedule",
     "choreDay", "choreDayRow", "choreDaysRow", "choreDays", "choreClock", "choreClockHint", "choreMinutes", "chorePtsHint",
     "choreCore", "choreTime", "choreWho", "choreNotes", "saveChoreBtn", "deleteChoreBtn",
     "rewardsSheet", "rewardsBody", "whoSheet",
     "shoppingBtn", "shoppingCount", "shoppingSheet", "shoppingForm", "shoppingNew", "shoppingList",
     "choreKindRow", "oneoffSheet", "oneoffSheetTitle", "oneoffKindRow", "oneoffTitle", "oneoffDue", "oneoffDueClear",
     "oneoffWho", "oneoffMinutes", "oneoffPtsHint", "oneoffNotes", "saveOneoffBtn", "deleteOneoffBtn",
     "holidaySheet", "holidaySheetTitle", "holidayOn", "holidayName", "saveHolidayBtn"
    ].forEach(function (id) { els[id] = $(id); });
  }

  // ---------- derived game state (recomputed on each render) ----------
  var genCache = {};   // week stamp -> generated chores (all, including hidden seasonal)
  var tplIndex = null; // template key -> effective template

  function resetCaches() { genCache = {}; tplIndex = null; }

  function templates() {
    if (!tplIndex) {
      tplIndex = {};
      Store.effectiveBaseTemplates().concat(Store.getCustomTemplates()).forEach(function (t) { tplIndex[t.key] = t; });
    }
    return tplIndex;
  }

  // A week's chores with the office-day rule applied, so every reader (cards, points, streaks,
  // core counts, filters) sees the same owner. A manual swap still wins via Store.assigneeFor.
  function generated(monday) {
    var st = Logic.stamp(monday);
    if (!genCache[st]) {
      genCache[st] = Logic.applyOfficeDays(
        Logic.generateWeek(monday, Store.getCustomTemplates(), Store.effectiveBaseTemplates()),
        monday, Store.isOfficeDay, Store.hasAssigneeOverride);
    }
    return genCache[st];
  }

  // A week's chores as they count: hidden out-of-season chores left out, and on a holiday only Roo's care
  // and anything already ticked.
  function weekChores(monday) {
    var inSeason = Store.mowingInSeason();
    return Logic.applyHolidays(generated(monday).filter(function (c) { return !Logic.isHiddenSeasonal(c, inSeason); }),
      monday, Store.isHoliday, Store.isDone);
  }

  // Points for an old done field without `pts`: from the chore's minutes.
  function ptsOfId(id) {
    var key = (id || "").split("|")[1];
    var t = templates()[key];
    if (t) return Game.points(Logic.minutesOf(t));
    if (Seed.RETIRED_MINUTES[key]) return Game.points(Seed.RETIRED_MINUTES[key]);
    return Game.points(Seed.DEFAULT_MINUTES);
  }

  // Assignee for an instance id (override, else the generated owner).
  function assigneeOfId(id) {
    var o = Store.getDoc().overrides[id];
    if (o && o.assignee && typeof o.assignee.v === "string") return personOf(o.assignee.v);
    var st = (id || "").split("|")[0];
    if (!/^\d{8}$/.test(st)) return null;
    var list = generated(Logic.dateFromStamp(st));
    for (var i = 0; i < list.length; i++) { if (list[i].instanceID === id) return list[i].assignee; }
    return null;
  }

  function tallyOpts(prefix) { return { prefix: prefix, ptsOf: ptsOfId, assigneeOf: assigneeOfId, oneoffDone: Store.getDoc().oneoffDone }; }
  function lifetime() { return Game.tally(Store.getDoc().overrides, tallyOpts(null)); }
  function weekTally(monday) { return Game.tally(Store.getDoc().overrides, tallyOpts(Logic.stamp(monday))); }

  function streakOf(person) {
    return Game.streak(person, new Date(), weekChores, Store.assigneeFor, Store.isDone, null, Store.isHoliday, Store.missedBy && Store.missedBy(person));
  }

  // Points and streaks begin on Seed.START. Before that the week on screen says so instead of scoring.
  function inGame() { return Game.started(Logic.stamp(currentMonday)); }
  function startText() {
    return "Points " + (Game.started(Logic.stamp(new Date())) ? "started" : "start") + " on Monday " + fmtDate(Logic.dateFromStamp(Seed.START));
  }

  function teamRewards() { return Store.getRewards().filter(function (r) { return r.kind === "team"; }); }
  function personalRewards() {
    return Store.getRewards().filter(function (r) { return r.kind === "personal"; })
      .sort(function (a, b) { return a.cost - b.cost; });
  }

  function teamInfo(monday) {
    var target = Game.teamTarget(weekChores(monday));
    var total = weekTally(monday).team;
    var goal = Game.teamGoalFor(teamRewards(), Store.teamGoalKey(Logic.stamp(monday)), Logic.weekIndex(monday));
    return { target: target, total: total, goal: goal, full: target > 0 && total >= target };
  }

  function balances() {
    var life = lifetime();
    var reds = Store.getRedemptions();
    return {
      life: life,
      me: Game.balance(life.me, reds, "me"),
      anna: Game.balance(life.anna, reds, "anna")
    };
  }

  // ---------- drawing ----------
  // Changes what `el` shows into `html`, touching only the parts that differ. Everything else stays the same
  // element, so the focus, half-typed words and running animations survive. `data-k` names a card or a row, so
  // it is still the same one when others are added or taken away around it.
  function draw(el, html) {
    if (!el || el.drawn === html) return;
    var focused = document.activeElement, want = document.createElement("div");
    el.drawn = html;
    want.innerHTML = html;
    matchChildren(el, want);
    // Moving an element takes the focus off it.
    if (focused && focused !== document.activeElement && el.contains(focused)) focused.focus({ preventScroll: true });
  }

  function keyOf(node) { return node.nodeType === 1 ? node.getAttribute("data-k") : null; }

  function matchChildren(el, want) {
    var wanted = Object.create(null), kept = Object.create(null);   // nothing in them but what is put there
    [].forEach.call(want.childNodes, function (n) { if (keyOf(n)) wanted[keyOf(n)] = true; });
    [].slice.call(el.childNodes).forEach(function (n) {
      var k = keyOf(n);
      if (k && wanted[k]) kept[k] = n; else if (k) el.removeChild(n);
    });
    var at = el.firstChild;
    [].slice.call(want.childNodes).forEach(function (n) {
      var k = keyOf(n), have = k ? kept[k] : (at && !keyOf(at) && at.nodeName === n.nodeName ? at : null);
      if (!have) { el.insertBefore(n, at); return; }
      if (have === at) at = at.nextSibling; else el.insertBefore(have, at);
      matchNode(have, n);
    });
    while (at) { var next = at.nextSibling; el.removeChild(at); at = next; }
  }

  function matchNode(have, want) {
    if (have.nodeType !== 1) { if (have.nodeValue !== want.nodeValue) have.nodeValue = want.nodeValue; return; }
    var box = have.nodeName === "INPUT" || have.nodeName === "TEXTAREA", typed = box && have.value !== have.defaultValue;
    [].slice.call(have.attributes).forEach(function (a) { if (!want.hasAttribute(a.name)) have.removeAttribute(a.name); });
    [].forEach.call(want.attributes, function (a) { if (have.getAttribute(a.name) !== a.value) have.setAttribute(a.name, a.value); });
    matchChildren(have, want);
    if (box && !typed) have.value = have.defaultValue;
  }

  // Runs `fn`, which redraws the days, and keeps the card at the top of the screen where it was.
  function keepPlace(fn) {
    var seen = [];
    [].forEach.call(els.days.querySelectorAll(".day-head, .chore"), function (c) {
      var r = c.getBoundingClientRect();
      if (r.bottom > foldedHeight && r.top < window.innerHeight) seen.push({ el: c, top: r.top });
    });
    fn();
    var still = seen.filter(function (s) { return els.days.contains(s.el); })[0];
    var moved = still ? still.el.getBoundingClientRect().top - still.top : 0;
    if (moved) window.scrollBy(0, moved);
  }

  // ---------- render ----------
  function render() {
    followClock();
    shownDay = Logic.stamp(new Date());
    resetCaches();
    renderFilters();

    var all = weekChores(currentMonday);
    var chores = all.filter(function (c) { return matchesFilter(Store.assigneeFor(c)); });
    choreMap = {};
    chores.forEach(function (c) { choreMap[c.instanceID] = c; });

    var thisWeek = isThisWeek();
    els.weekRange.textContent = weekRangeLabel();
    els.weekSub.textContent = thisWeek ? "This week" : "Plan";

    renderScoreboard(thisWeek);

    // group by day
    var byDay = {};
    chores.forEach(function (c) { (byDay[c.dayIndex] = byDay[c.dayIndex] || []).push(c); });

    // One-off jobs: on their day, on the day they were ticked, or on today when they have no day or are late.
    var oneoffs = Store.getOneoffs(), todayIso = Logic.isoDay(new Date()), oneoffDays = {};
    oneoffMap = {};
    for (var di = 0; di < 7; di++) {
      var list = Logic.oneoffsOn(oneoffs, Logic.isoDay(Logic.dateForDayIndex(currentMonday, di)), todayIso)
        .filter(function (j) { return matchesFilter(j.who); });
      if (!list.length) continue;
      oneoffDays[di] = list;
      list.forEach(function (j) { oneoffMap[j.id] = j; });
      byDay[di] = byDay[di] || [];
    }
    // A holiday always shows, so it can be taken off again.
    for (var hd = 0; hd < 7; hd++) {
      if (Store.isHoliday(Logic.isoDay(Logic.dateForDayIndex(currentMonday, hd)))) byDay[hd] = byDay[hd] || [];
    }
    var days = Object.keys(byDay).map(Number).sort(function (a, b) { return a - b; });

    var todayIdx = thisWeek ? Logic.dayIndexOf(new Date()) : -1;
    var html = "";
    if (!days.length) {
      html = '<div class="empty"><div class="big">🐾</div>Nothing scheduled this week.</div>';
    }
    days.forEach(function (di) {
      html += dayHTML(di, byDay[di], todayIdx === di, oneoffDays[di] || []);
    });
    keepPlace(function () { draw(els.days, html); });
    measureTopbar();

    // focus today when the week changes
    if (thisWeek && lastStamp !== Logic.stamp(currentMonday)) {
      toToday(opened && !(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches));   // jump on open, glide after
      if (!opened) untilUsed(function () { measureTopbar(); toToday(); });   // and again while the page settles to its width
    }
    opened = true;
    lastStamp = Logic.stamp(currentMonday);
  }

  function toToday(glide) {
    var el = isThisWeek() && $("day-" + Logic.dayIndexOf(new Date()));
    if (!el) return;
    if (el === els.days.querySelector(".day-head")) el = document.querySelector(".app");   // the first day is in view from the very top
    el.scrollIntoView({ behavior: glide ? "smooth" : "auto", block: "start" });
  }

  // Runs `fn` again whenever the page changes size, until it is first used.
  function untilUsed(fn) {
    var uses = ["pointerdown", "keydown", "wheel"];
    function stop() {
      window.removeEventListener("resize", fn);
      uses.forEach(function (n) { document.removeEventListener(n, stop, true); });
    }
    window.addEventListener("resize", fn);
    uses.forEach(function (n) { document.addEventListener(n, stop, { capture: true, passive: true }); });
    setTimeout(fn, 60);
  }

  function clock(d) { return ("0" + d.getHours()).slice(-2) + ":" + ("0" + d.getMinutes()).slice(-2); }

  function isThisWeek() {
    return Logic.stamp(currentMonday) === Logic.stamp(Logic.mondayStart(new Date()));
  }

  // What stays at the top of the screen: the title, week and meals, then the folded scoreboard, then the filters.
  // Each sticks under the one before, and "scroll to today" stops below them all, whatever their heights.
  var headHeight = 0, foldedHeight = 0;
  function measureTopbar() {
    var tb = document.querySelector(".topbar"), root = document.documentElement.style;
    if (!tb || !els.scoreLine) return;
    var head = tb.offsetHeight, folded = head + els.scoreLine.offsetHeight + els.filterRow.offsetHeight;
    if (head !== headHeight) root.setProperty("--head-h", head + "px");
    if (folded !== foldedHeight) root.setProperty("--folded-h", folded + "px");
    headHeight = head;
    foldedHeight = folded;
  }

  function renderScoreboard(thisWeek) {
    var me = Store.phoneRole();
    var wk = weekTally(currentMonday);
    var life = lifetime();
    var team = teamInfo(currentMonday);

    // Has Roo been fed today, by whom and when? Ticks sync, so both phones show the same answer.
    var today = new Date(), todayIdx = Logic.dayIndexOf(today);
    var meals = Logic.mealStatus(weekChores(Logic.mondayStart(today)).filter(function (c) { return c.dayIndex === todayIdx; }),
      Store.doneInfo, clock(today));
    draw(els.rooDay, '<span aria-hidden="true">🐾</span> ' + meals.map(function (m) {
      var name = m.meal === "breakfast" ? "Breakfast" : "Dinner";
      if (m.done) {
        return '<span class="fed">' + name + " ✓" + (m.by ? " " + esc(Store.name(m.by)) : "") + (m.at ? " " + clock(new Date(m.at)) : "") + "</span>";
      }
      if (m.missing) return '<span class="late">no ' + m.meal + " card today</span>";
      return m.late ? '<span class="late">' + name + " not ticked" + (m.due ? ", was due " + m.due : "") + "</span>" : name + (m.due ? " due " + m.due : " not ticked");
    }).join(" · "));

    // `line` is the same in one thin row, for when the list is scrolled.
    var h = '<div class="score-cards">', line = "";
    Game.PEOPLE.forEach(function (p) {
      var lv = Game.level(life[p]);
      var st = streakOf(p);
      var nm = Store.name(p);
      h += '<div class="score-card" style="--c:' + colorVar(p) + '">';
      h += '<div class="sc-head"><b>' + esc(nm) + "</b>" + (me === p ? '<span class="you">You</span>' : "") +
           '<span class="sc-pts" title="Points ' + (thisWeek ? "this week" : "that week") + '"><strong>' + wk[p] + "</strong> pts</span></div>";
      h += '<div class="sc-meta"><span title="Streak: days in a row with every core job done">🔥 ' + plural(st, "day") +
           "</span><span>Level " + lv.level + "</span></div>";
      h += '<div class="lvl-bar" title="' + lv.toNext + ' points to level ' + (lv.level + 1) + '"><div style="width:' + lv.pct + '%"></div></div>';
      h += "</div>";
      line += '<span class="sl-who" style="--c:' + colorVar(p) + '"><b>' + esc(nm) + "</b><strong>" + wk[p] + '</strong><span class="sl-streak">🔥' + st + "</span></span>";
    });
    h += "</div>";

    if (!inGame()) {
      draw(els.scoreboard, h + '<div class="team"><div class="team-head"><span><b>' + startText() +
        '</b></span><span class="link">Rewards ›</span></div></div>');
      draw(els.scoreLine, '<span class="sl-start">' + startText() + '</span><span class="link">›</span>');
      return;
    }
    var pct = team.target ? Math.min(100, Math.round(team.total / team.target * 100)) : 0;
    var goalTitle = team.goal ? team.goal.title : "the team reward";
    h += '<div class="team' + (team.full ? " full" : "") + '">';
    h += '<div class="team-head"><span>' + (team.full
          ? "Unlocked: <b>" + esc(goalTitle) + "</b>"
          : "Team goal: <b>" + esc(goalTitle) + "</b>") + "</span>" +
         "<strong>" + team.total + "/" + team.target + '</strong><span class="link">Rewards ›</span></div>';
    h += '<div class="bar"><div class="bar-fill" style="width:' + pct + '%"></div></div>';
    h += "</div>";
    draw(els.scoreboard, h);
    draw(els.scoreLine, line + '<span class="sl-team' + (team.full ? " full" : "") + '"><span class="bar"><span class="bar-fill" style="width:' + pct +
      '%"></span></span><strong>' + (team.full ? "✓" : pct + "%") + '</strong></span><span class="link">›</span>');
  }

  function dayHTML(di, items, isToday, oneoffs) {
    items = items.slice().sort(Logic.ordering);
    var core = items.filter(function (c) { return c.core; });
    var bonus = items.filter(function (c) { return !c.core; });

    var coreDone = 0;
    core.forEach(function (c) { if (Store.isDone(c.instanceID)) coreDone++; });
    var complete = core.length > 0 && coreDone === core.length;

    var ymd = Logic.stamp(Logic.dateForDayIndex(currentMonday, di));
    var isWorkday = di <= 4;                       // office days only exist Monday to Friday
    var officeOn = isWorkday && Store.isOfficeDay(ymd);
    var holiday = Store.getHoliday(Logic.isoDay(Logic.dateForDayIndex(currentMonday, di)));

    var h = '<section data-k="day' + di + '">';
    h += '<div class="day-head" data-k="head" id="day-' + di + '">';
    h += '<div class="day-title"><b>' + Seed.DAY_FULL[di] + '</b><small>' + dayDateLabel(di) + '</small></div>';
    if (isToday) h += '<span class="today-pill">Today</span>';
    h += '<div class="day-spacer"></div>';
    if (isWorkday) {
      h += '<button class="office-btn ' + (officeOn ? "on" : "") + '" data-act="office" data-di="' + di +
           '" aria-label="Toggle ' + esc(Store.name("anna")) + ' office day">💼</button>';
    }
    if (els.holidaySheet) {
      h += '<button class="office-btn holiday-btn ' + (holiday ? "on" : "") + '" data-act="holiday" data-di="' + di +
           '" aria-label="Holiday on ' + Seed.DAY_FULL[di] + (holiday ? ", on" : "") + '">🎉</button>';
    }
    h += '<div class="day-progress" title="Core jobs done">' + coreDone + "/" + core.length + (complete ? " ✓" : "") + "</div>";
    h += "</div>";

    if (holiday) {
      h += '<div class="office-banner holiday-banner" data-k="holiday"><span class="ico">🎉</span><span>' + (holiday.name ? "<b>" + esc(holiday.name) + "</b> · " : "") +
           "Holiday: no house jobs. Roo's care and one-off jobs still show.</span></div>";
    }
    if (officeOn) {
      h += '<div class="office-banner" data-k="office"><span class="ico">💼</span><span>' + esc(officeText(di)) + "</span></div>";
    }

    h += '<div class="section-label" data-k="core-label">' + (isToday ? "Today's core" : "Core jobs") + "</div>";
    h += '<div class="day-chores" data-k="core">';
    if (!core.length) h += '<p class="none">No core jobs.</p>';
    core.forEach(function (c) { h += choreHTML(c); });
    h += "</div>";

    if (oneoffs && oneoffs.length) {
      h += '<div class="section-label" data-k="oneoff-label">One-off jobs</div><div class="day-chores" data-k="oneoffs">';
      oneoffs.forEach(function (j) { h += oneoffHTML(j); });
      h += "</div>";
    }

    if (bonus.length) {
      var open = isBonusOpen(ymd);
      var avail = 0, bonusDone = 0;
      bonus.forEach(function (c) {
        if (Store.isDone(c.instanceID)) bonusDone++;
        else avail += Game.points(c.minutes);
      });
      h += '<button class="bonus-toggle' + (open ? " open" : "") + '" data-k="bonus-toggle" data-act="bonus" data-ymd="' + ymd +
           '" aria-expanded="' + open + '"><span>Bonus jobs <span class="muted">· ' + bonus.length +
           (bonusDone ? " (" + bonusDone + " done)" : "") + '</span></span><span class="bonus-pts">' +
           (!avail ? "all done" : inGame() ? "+" + avail + " pts" : "") + '</span><span class="chev" aria-hidden="true">›</span></button>';
      if (open) {
        h += '<div class="day-chores bonus" data-k="bonus">';
        bonus.forEach(function (c) { h += choreHTML(c); });
        h += "</div>";
      }
    }
    return h + "</section>";
  }

  // Office-day reminder (Anna at the office 08:00 to 18:00).
  function officeText(di) {
    if (di <= 3) return "Roo is with " + Store.name("anna") + "'s mum today, or she comes over.";
    return Store.name("me") + " is home today, so Roo is covered.";
  }

  function choreHTML(c) {
    var assignee = Store.assigneeFor(c);
    var done = Store.isDone(c.instanceID);
    var cat = Seed.CATEGORIES[c.category] || { label: c.category, icon: "•" };
    var ownerCol = colorVar(assignee);
    var pts = Game.points(c.minutes);

    var h = '<article class="chore ' + (done ? "done" : "") + (cat.rooCare ? " roo" : "") +
            '" data-k="' + esc(c.instanceID) + '" style="--owner:' + ownerCol + '">';

    // Every chore can be edited or removed.
    h += '<button class="edit-btn" data-act="edit" data-key="' + esc(c.templateKey) +
         '" aria-label="Edit ' + esc(c.title) + '">✏️</button>';

    h += '<div class="chore-top">';
    h += '<button class="done-btn ' + (done ? "checked" : "") + '" data-act="done" data-id="' + esc(c.instanceID) +
         '" aria-label="' + (done ? "Mark not done: " : "Mark done: ") + esc(c.title) + '">' + (done ? "✓" : "○") + "</button>";
    h += '<div class="chore-main">';
    h += '<div class="chore-title">' + esc(c.title) + "</div>";
    var time = c.time || Seed.TIME_LABEL[c.timeOfDay];
    h += '<div class="chore-meta">' + (inGame() ? '<span class="pts" title="' + plural(pts, "point") + '">+' + pts + "</span>" : "") +
         '<span class="cat-ico">' + cat.icon + "</span> " + esc(cat.label) +
         (time ? " · " + esc(time) : "") + "</div>";
    if (c.notes) h += '<div class="chore-notes">' + esc(c.notes) + "</div>";
    h += "</div></div>";

    if (Logic.canSwap(c)) {
      h += '<div class="owner-picker">';
      Seed.SWAP_TARGETS.forEach(function (role) {
        var sel = role === assignee;
        h += '<button class="seg ' + (sel ? "sel" : "") + '" style="--c:' + colorVar(role) +
             '" data-act="swap" data-id="' + esc(c.instanceID) + '" data-role="' + role +
             '" aria-label="Assign to ' + esc(Store.name(role)) + '"' + (sel ? ' aria-pressed="true"' : "") + ">" +
             (sel ? '<span class="tick">✓</span>' : "") + esc(Store.name(role)) + "</button>";
      });
      h += "</div>";
    } else {
      var nm = Store.name(assignee);
      h += '<button class="locked-chip" style="--owner:' + ownerCol + '" data-act="locked" data-id="' + esc(c.instanceID) + '">';
      h += '<span class="av" style="background:' + ownerCol + '">' + esc(initialOf(nm, "A")) + "</span>";
      h += esc(nm) + " 🔒</button>";
    }

    h += "</article>";
    return h;
  }

  // A one-off job's card: like a chore's, with the day it was due when that has passed.
  function oneoffHTML(j) {
    var ownerCol = colorVar(j.who), id = esc(j.id);
    var h = '<article class="chore oneoff ' + (j.done ? "done" : "") + '" data-k="' + id + '" style="--owner:' + ownerCol + '">';
    h += '<button class="edit-btn" data-act="oneoff-edit" data-id="' + id + '" aria-label="Edit ' + esc(j.title) + '">✏️</button>';
    h += '<div class="chore-top">';
    h += '<button class="done-btn ' + (j.done ? "checked" : "") + '" data-act="oneoff-done" data-id="' + id +
         '" aria-label="' + (j.done ? "Mark not done: " : "Mark done: ") + esc(j.title) + '">' + (j.done ? "✓" : "○") + "</button>";
    h += '<div class="chore-main">';
    h += '<div class="chore-title">' + esc(j.title) + "</div>";
    h += '<div class="chore-meta">' + (inGame() ? '<span class="pts" title="' + plural(j.pts, "point") + '">+' + j.pts + "</span>" : "") +
         '<span class="cat-ico">📌</span> One-off' + (j.late ? ' · <span class="late">Was due ' + esc(Logic.dayLabel(j.due)) + "</span>" : "") + "</div>";
    if (j.notes) h += '<div class="chore-notes">' + esc(j.notes) + "</div>";
    h += "</div></div>";
    h += '<div class="owner-picker">';
    Seed.SWAP_TARGETS.forEach(function (role) {
      var sel = role === j.who;
      h += '<button class="seg ' + (sel ? "sel" : "") + '" style="--c:' + colorVar(role) +
           '" data-act="oneoff-who" data-id="' + id + '" data-role="' + role +
           '" aria-label="Assign to ' + esc(Store.name(role)) + '"' + (sel ? ' aria-pressed="true"' : "") + ">" +
           (sel ? '<span class="tick">✓</span>' : "") + esc(Store.name(role)) + "</button>";
    });
    h += "</div></article>";
    return h;
  }

  // ---------- bonus section open/closed (local only) ----------
  function readBonusOpen() {
    try { return JSON.parse(localStorage.getItem(BONUS_KEY) || "{}") || {}; } catch (e) { return {}; }
  }
  function isBonusOpen(ymd) { return !!readBonusOpen()[ymd]; }
  function toggleBonus(ymd) {
    var m = readBonusOpen();
    if (m[ymd]) delete m[ymd]; else m[ymd] = 1;
    // keep it small: forget days more than five weeks old
    var cutoff = Logic.stamp(Logic.addWeeks(Logic.mondayStart(new Date()), -5));
    Object.keys(m).forEach(function (k) { if (k < cutoff) delete m[k]; });
    try { localStorage.setItem(BONUS_KEY, JSON.stringify(m)); } catch (e) {}
  }

  // ---------- interactions ----------
  function wireTopbar() {
    els.days.addEventListener("click", onDayClick);
    els.prevWeek.addEventListener("click", function () { currentMonday = Logic.addWeeks(currentMonday, -1); render(); });
    els.nextWeek.addEventListener("click", function () { currentMonday = Logic.addWeeks(currentMonday, 1); render(); });
    els.weekLabelBtn.addEventListener("click", function () { currentMonday = Logic.mondayStart(new Date()); lastStamp = null; render(); });
    els.settingsBtn.addEventListener("click", openSettings);
    els.syncChip.addEventListener("click", openSettings);
    els.addChoreBtn.addEventListener("click", function () { openChoreForm(null); });
    // Folded, the scoreboard is one thin line. With Roo's meals above it, that is tall enough to press.
    [els.scoreboard, els.scoreLine, els.rooDay].forEach(function (el) { if (el) el.addEventListener("click", openRewards); });
    els.toast.addEventListener("click", onToastClick);
    els.scoreboard.addEventListener("keydown", function (e) {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openRewards(); }
    });
    els.filterRow.addEventListener("click", function (e) {
      var b = e.target.closest("[data-filter]");
      if (!b) return;
      currentFilter = b.getAttribute("data-filter");
      render();
    });
  }

  function matchesFilter(assignee) {
    if (currentFilter === "all") return true;
    if (currentFilter === "me") return assignee === "me" || assignee === "both";
    if (currentFilter === "anna") return assignee === "anna" || assignee === "both";
    return true;
  }

  function renderFilters() {
    var defs = [["all", "All"], ["me", Store.name("me")], ["anna", Store.name("anna")]];
    draw(els.filterRow, defs.map(function (d) {
      var active = currentFilter === d[0];
      return '<button class="chip ' + (active ? "active" : "") + '" data-filter="' + d[0] +
             '" role="tab" aria-selected="' + active + '">' + esc(d[1]) + "</button>";
    }).join(""));
  }

  // Build a short toast describing what just synced in from the other phone.
  function describeChanges(changes) {
    changes = (changes || []).filter(function (c) { return c.kind !== "shopClear"; });
    if (!changes.length) return null;
    // Redemptions are always worth saying, even in a big batch.
    var redeems = changes.filter(function (c) { return c.kind === "redeem"; }).map(function (c) {
      return Store.name(c.who) + " redeemed: " + (c.title || "a reward");
    });
    if (redeems.length) return redeems.join(" · ");
    var shop = changes.filter(function (c) { return /^shop/.test(c.kind); });
    if (shop.length === changes.length && shop.length > 2) return "Shopping list updated.";
    if (changes.length > 2) return "Plan updated.";
    return changes.map(function (c) {
      if (c.kind === "assignee") return Store.name(c.value) + ": “" + shorten(titleFromId(c.id)) + "”";
      if (c.kind === "done") return (c.value ? "✓ " : "○ ") + "“" + shorten(titleFromId(c.id)) + "”";
      if (c.kind === "name") return "Name updated";
      if (c.kind === "season") return "Garden jobs " + (c.value ? "in season" : "hidden");
      if (c.kind === "office") return "Office day " + (c.value ? "set" : "cleared");
      if (c.kind === "customAdd") return "＋ New chore: “" + shorten(c.title || "chore") + "”";
      if (c.kind === "customRemove") return "Chore removed";
      if (c.kind === "templateEdit") return "A chore was edited";
      if (c.kind === "templateRemove") return "A chore was removed";
      if (c.kind === "rewardEdit" || c.kind === "rewardRemove") return "Rewards updated";
      if (c.kind === "teamGoal") return "Team reward: " + rewardTitle(c.value);
      if (c.kind === "shopAdd") return "🛒 " + shorten(c.title || "Shopping");
      if (c.kind === "shopBought") return "🛒 Bought: " + shorten(c.title || "");
      if (c.kind === "shopEdit" || c.kind === "shopRemove") return "Shopping list updated";
      if (c.kind === "oneoffAdd") return "＋ One-off job: “" + shorten(c.title || "a job") + "”";
      if (c.kind === "oneoffDone") return (c.value ? "✓ " : "○ ") + "“" + shorten(c.title || "a one-off job") + "”";
      if (c.kind === "oneoffEdit" || c.kind === "oneoffRemove") return "One-off jobs updated";
      if (c.kind === "holiday") return (c.value ? "Holiday: " + (c.name || Logic.dayLabel(c.day)) : "No longer a holiday: " + Logic.dayLabel(c.day));
      if (c.kind === "redeemFulfilled") return (c.value ? "Reward given: " : "Reward not given yet: ") + (c.title || "");
      if (c.kind === "redeemCancel") return "Redemption cancelled: " + (c.title || "");
      return "Updated";
    }).join(" · ");
  }

  function rewardTitle(key) {
    var r = Store.getRewards().filter(function (x) { return x.key === key; })[0];
    return r ? r.title : "changed";
  }

  function titleFromId(id) {
    var key = (id || "").split("|")[1];
    var t = templates()[key];
    if (t) return t.binColour ? "Put the bin out" : t.title;
    return "a chore";
  }

  function shorten(s) { return s.length > 32 ? s.slice(0, 30) + "…" : s; }

  // A quick second tap on the same spot is an accident, and would take the tick off again. It is left out here,
  // unless it came from a keyboard.
  var lastTick = { at: -1000, x: 0, y: 0 };
  function tappedTwice(e) {
    var at = performance.now();
    if (e.detail && at - lastTick.at < 350 && Math.abs(e.clientX - lastTick.x) < 24 && Math.abs(e.clientY - lastTick.y) < 24) return true;
    lastTick = { at: at, x: e.clientX, y: e.clientY };
    return false;
  }

  function onDayClick(e) {
    var btn = e.target.closest("[data-act]");
    if (!btn) return;
    var act = btn.getAttribute("data-act");
    if (/done$/.test(act) && tappedTwice(e)) return;

    if (act === "done") {
      onTick(btn);
    } else if (act === "swap") {
      var id2 = btn.getAttribute("data-id");
      var role = btn.getAttribute("data-role");
      var chore2 = choreMap[id2];
      if (!Logic.canSwap(chore2)) { toast(Logic.lockReason(chore2)); return; }
      if (Store.assigneeFor(chore2) !== role) Store.setAssignee(id2, role);
    } else if (act === "locked") {
      toast(Logic.lockReason(choreMap[btn.getAttribute("data-id")]) || "Locked.");
    } else if (act === "office") {
      var di = +btn.getAttribute("data-di");
      var ymd = Logic.stamp(Logic.dateForDayIndex(currentMonday, di));
      Store.setOfficeDay(ymd, !Store.isOfficeDay(ymd));
    } else if (act === "edit") {
      openChoreForm(btn.getAttribute("data-key"));
    } else if (act === "bonus") {
      toggleBonus(btn.getAttribute("data-ymd"));
      render();
    } else if (act === "oneoff-done") {
      onOneoffTick(btn);
    } else if (act === "oneoff-who") {
      Store.changeOneoff(btn.getAttribute("data-id"), { who: btn.getAttribute("data-role") });
    } else if (act === "oneoff-edit") {
      openOneoffForm(btn.getAttribute("data-id"));
    } else if (act === "holiday") {
      openHolidayForm(Logic.isoDay(Logic.dateForDayIndex(currentMonday, +btn.getAttribute("data-di"))));
    }
  }

  // ---------- ticking + feedback ----------
  // Who has finished all their core jobs on a day of the current week (and has some).
  function coreStatus(di) {
    var day = weekChores(currentMonday).filter(function (c) { return c.dayIndex === di; });
    var out = {};
    Game.PEOPLE.forEach(function (p) {
      out[p] = Game.coreFor(day, p, Store.assigneeFor).length > 0 &&
               Game.dayKept(day, p, Store.assigneeFor, Store.isDone);
    });
    return out;
  }

  function onTick(btn) {
    var id = btn.getAttribute("data-id");
    var chore = choreMap[id];
    if (!chore) return;
    if (Store.isDone(id)) { Store.setDone(id, false, null); return; }

    var assignee = Store.assigneeFor(chore);
    var by = Store.phoneRole() || (assignee === "both" ? null : assignee);
    var pts = Game.points(chore.minutes);
    var rect = btn.getBoundingClientRect();
    var before = coreStatus(chore.dayIndex);
    var teamBefore = teamInfo(currentMonday).full;

    Store.setDone(id, true, by, { pts: pts, owner: assignee });   // re-renders
    if (!inGame()) { toast("Ticked. " + startText() + "."); return; }
    floatPoints(rect, pts);

    var after = coreStatus(chore.dayIndex);
    var isToday = isThisWeek() && chore.dayIndex === Logic.dayIndexOf(new Date());
    var offDay = Store.isHoliday(Logic.isoDay(Logic.dateForDayIndex(currentMonday, chore.dayIndex)));
    var msgs = [];
    Game.PEOPLE.forEach(function (p) {
      if (offDay || before[p] || !after[p]) return;   // a holiday has no core jobs to finish
      var who = (p === Store.phoneRole()) ? "Your" : Store.name(p) + "'s";
      var when = isToday ? "today" : Seed.DAY_FULL[chore.dayIndex];
      var m = who + " core jobs are done for " + when + ".";
      if (isToday) m += " Streak: " + plural(streakOf(p), "day") + ".";
      msgs.push(m);
    });
    var team = teamInfo(currentMonday);
    if (!teamBefore && team.full) {
      msgs.push("Team goal reached. " + (team.goal ? team.goal.title + " is unlocked." : "Reward unlocked."));
      var sb = els.scoreboard.querySelector(".team");
      if (sb) sb.classList.add("just-filled");
    }
    if (msgs.length) toast(msgs.join(" "), 4200);
  }

  // A one-off job is ticked for today, whichever day it was shown on, and stays on today once done.
  // It earns points but is not part of the core jobs, so it never changes a streak.
  function onOneoffTick(btn) {
    var id = btn.getAttribute("data-id"), j = oneoffMap[id];
    if (!j) return;
    if (j.done) { Store.setOneoffDone(id, false); return; }
    var rect = btn.getBoundingClientRect(), thisMonday = Logic.mondayStart(new Date());
    var teamBefore = teamInfo(thisMonday).full;
    Store.setOneoffDone(id, true, Store.phoneRole() || (j.who === "both" ? null : j.who));   // re-renders
    if (!Game.started(Logic.stamp(new Date()))) { toast("Ticked. " + startText() + "."); return; }
    floatPoints(rect, j.pts);
    var team = teamInfo(thisMonday);
    if (!teamBefore && team.full) {
      toast("Team goal reached. " + (team.goal ? team.goal.title + " is unlocked." : "Reward unlocked."), 4200);
      var sb = els.scoreboard.querySelector(".team");
      if (sb && isThisWeek()) sb.classList.add("just-filled");
    }
  }

  // A brief "+N" that rises from the tick button.
  function floatPoints(rect, pts) {
    var el = document.createElement("div");
    el.className = "pts-float";
    el.textContent = "+" + pts;
    el.setAttribute("aria-hidden", "true");
    el.style.left = Math.round(rect.left + rect.width / 2) + "px";
    el.style.top = Math.round(rect.top) + "px";
    document.body.appendChild(el);
    setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 1000);
  }

  // ---------- whose phone ----------
  function wireWhoSheet() {
    els.whoSheet.addEventListener("click", function (e) {
      var b = e.target.closest("[data-role]");
      if (!b) return;
      Store.setPhoneRole(b.getAttribute("data-role"));
      els.whoSheet.hidden = true;
      toast("Got it. This is " + Store.name(b.getAttribute("data-role")) + "'s phone.");
    });
  }

  function openWhoSheet() {
    els.whoSheet.querySelectorAll("[data-role]").forEach(function (b) {
      b.textContent = Store.name(b.getAttribute("data-role"));
    });
    els.whoSheet.hidden = false;
  }

  function renderPhoneRoleRow() {
    var role = Store.phoneRole();
    draw(els.phoneRoleRow, ["me", "anna"].map(function (r) {
      var sel = role === r;
      return '<button class="seg ' + (sel ? "sel" : "") + '" type="button" style="--c:' + colorVar(r) +
             '" data-phone="' + r + '"' + (sel ? ' aria-pressed="true"' : "") + ">" +
             (sel ? '<span class="tick">✓</span>' : "") + esc(Store.name(r)) + "</button>";
    }).join(""));
  }

  // ---------- settings ----------
  function wireSettings() {
    document.querySelectorAll('[data-close="settings"]').forEach(function (b) {
      b.addEventListener("click", closeSettings);
    });

    els.meName.addEventListener("input", function () { els.meAvatar.textContent = initialOf(els.meName.value, "A"); });
    els.annaName.addEventListener("input", function () { els.annaAvatar.textContent = initialOf(els.annaName.value, "A"); });
    els.meName.addEventListener("change", function () { Store.setName("me", els.meName.value); });
    els.annaName.addEventListener("change", function () { Store.setName("anna", els.annaName.value); });

    els.phoneRoleRow.addEventListener("click", function (e) {
      var b = e.target.closest("[data-phone]");
      if (!b) return;
      Store.setPhoneRole(b.getAttribute("data-phone"));
      renderPhoneRoleRow();
    });

    els.seasonToggle.addEventListener("change", function () { Store.setMowingInSeason(els.seasonToggle.checked); });

    els.connectBtn.addEventListener("click", function () {
      var code = (els.householdCode.value || "").trim();
      var wrong = Sync.codeProblem ? Sync.codeProblem(code) : code ? "" : "Enter a household code first.";
      if (wrong) { setSyncStatus(wrong, "err"); return; }
      Sync.connect(code);
    });
    els.disconnectBtn.addEventListener("click", function () { Sync.disconnect(); refreshSyncUI(); });
    els.randomCodeBtn.addEventListener("click", function () {
      els.householdCode.value = randomCode();
    });

    els.exportBtn.addEventListener("click", exportPlan);
    els.importBtn.addEventListener("click", function () { els.importFile.click(); });
    els.importFile.addEventListener("change", importPlan);
    els.resetBtn.addEventListener("click", function () {
      if (confirm("Clear this phone's swaps, ticks and settings?")) {
        Store.reset();
        toast("Reset done.");
      }
    });
    var restoreBtn = $("restoreBtn");
    if (restoreBtn) restoreBtn.addEventListener("click", function () {
      var n = Store.restoreRemovedTemplates();
      toast(n ? (n + " chore" + (n === 1 ? "" : "s") + " restored.") : "No removed chores to restore.");
    });
  }

  function openSettings() {
    els.meName.value = Store.name("me");
    els.annaName.value = Store.name("anna");
    els.meAvatar.textContent = initialOf(Store.name("me"), "A");
    els.annaAvatar.textContent = initialOf(Store.name("anna"), "A");
    els.seasonToggle.checked = Store.mowingInSeason();
    els.householdCode.value = Sync.currentCode() || "";
    renderPhoneRoleRow();
    renderRules();
    els.gymMe.textContent = "🏋️ " + Seed.GYM.note;
    refreshSyncUI();
    els.settingsSheet.hidden = false;
  }
  function closeSettings() { els.settingsSheet.hidden = true; }

  function renderRules() {
    var r = Seed.RULES;
    var items = [
      ["🌿", r.grass],
      ["🍴", r.foodAndDishes],
      ["🔄", r.sharing],
      ["🐾", Seed.DOG.name + " is a golden retriever (she/her). She gets a morning walk, a big walk in the day and two meals. At the weekend it's a morning out together. An evening walk is only for days she missed the big one."],
      ["🗑️", r.bins],
      ["⭐", r.points]
    ];
    els.rulesList.innerHTML = items.map(function (it) {
      return '<li><span class="ico">' + it[0] + "</span><span>" + esc(it[1]) + "</span></li>";
    }).join("");
  }

  function refreshSyncUI() {
    els.disconnectBtn.hidden = Sync.status() === "local";
    els.connectBtn.textContent = Sync.status() === "connected" ? "Reconnect" : "Connect";
    els.resetBtn.hidden = !!Sync.currentCode();   // while connected, everything cleared would come straight back
    if (!Sync.isConfigured()) {
      els.firebaseHint.textContent = "Sharing between phones is not set up. Everything stays on this phone.";
      setSyncStatus("On this phone only.", "");
    } else {
      els.firebaseHint.textContent = "Keep the code private. Anyone who has it could see the plan.";
      var s = Sync.status();
      if (s === "connected") setSyncStatus("Connected. Both phones share one live plan.", "ok");
      else if (s === "connecting") setSyncStatus("Connecting…", "");
      else if (s === "offline") setSyncStatus("Offline: changes are kept and sent later.", "");
      else if (s === "error") setSyncStatus((Sync.codeProblem && Sync.codeProblem(Sync.currentCode())) || "Couldn't connect. Check the household code.", "err");
      else setSyncStatus("Ready. Enter a household code and Connect.", "");
    }
  }
  function setSyncStatus(text, cls) {
    els.syncStatus.textContent = text;
    els.syncStatus.className = "status" + (cls ? " " + cls : "");
  }

  function onSyncStatus(status) {
    var words = { connected: "Synced", connecting: "Syncing…", offline: "Offline", error: "Sync off" }[status] || "Local";
    els.syncChip.className = "sync-chip " + status;
    els.syncChip.setAttribute("aria-label", "Sync: " + (status === "offline" ? "offline, changes are kept and sent later" : words));
    els.syncLabel.textContent = words;
    if (!els.settingsSheet.hidden) refreshSyncUI();
  }

  // ---------- rewards ----------
  var rewardsUI = { confirmKey: null, editing: false };

  // ---------- shopping list ----------
  var boughtOpen = false, shopHold = false;

  function wireShopping() {
    els.shoppingBtn.addEventListener("click", function () { els.shoppingSheet.hidden = false; renderShopping(); });
    document.querySelectorAll('[data-close="shopping"]').forEach(function (b) {
      b.addEventListener("click", function () {
        addTyped();                                // words typed but not added are kept, not lost
        if (document.activeElement) document.activeElement.blur();
        els.shoppingSheet.hidden = true;
      });
    });
    // Enter adds the item and leaves the box ready for the next one.
    els.shoppingForm.addEventListener("submit", function (e) { e.preventDefault(); addTyped(); els.shoppingNew.focus(); });
    // A list pasted in becomes one item per line.
    els.shoppingNew.addEventListener("paste", function (e) {
      var text = (e.clipboardData && e.clipboardData.getData("text")) || "";
      if (!/\n/.test(text.trim())) return;
      e.preventDefault();
      text.split("\n").forEach(function (line) { Store.addShopping(line, Store.phoneRole()); });
    });
    els.shoppingList.addEventListener("click", function (e) {
      var b = e.target.closest("[data-shop]");
      if (!b) return;
      var act = b.getAttribute("data-shop"), id = b.getAttribute("data-id");
      if (act === "tick" && tappedTwice(e)) return;
      if (act === "tick") Store.setShoppingDone(id, b.getAttribute("aria-checked") !== "true", Store.phoneRole());
      else if (act === "remove") takeOffList([id]);
      else if (act === "clear") takeOffList(Store.getShopping().filter(function (i) { return i.done; }).map(function (i) { return i.id; }));
      else if (act === "bought") { boughtOpen = !boughtOpen; renderShopping(); }
    });
    els.shoppingList.addEventListener("keydown", function (e) { if (e.key === "Enter" && e.target.tagName === "TEXTAREA") { e.preventDefault(); e.target.blur(); } });
    // The box grows with the words, so a long item can always be read.
    els.shoppingList.addEventListener("input", function (e) { e.target.parentNode.setAttribute("data-text", e.target.value); });
    els.shoppingList.addEventListener("focusout", function (e) {
      if (e.target.tagName !== "TEXTAREA") return;
      // The list is not redrawn until the press that took the focus away has landed, or that press would be lost.
      shopHold = true;
      // Only what was really changed here is saved, so looking at an item cannot undo the other phone's edit.
      var box = e.target, id = box.getAttribute("data-id");
      if (box.value !== box.defaultValue) {
        if (box.value.trim()) Store.renameShopping(id, box.value); else takeOffList([id]);
        Store.getShopping().forEach(function (i) { if (i.id === id) settle(box, i.text); });
      }
      setTimeout(function () { shopHold = false; renderShopping(); }, 250);
    });
  }

  // What was typed in a box has been saved, as `text`. Until then `draw` leaves the box alone.
  function settle(box, text) { box.defaultValue = text; box.value = text; }

  // Removes items, with a way back.
  function takeOffList(ids) {
    var gone = Store.getShopping().filter(function (i) { return ids.indexOf(i.id) >= 0; }).map(function (i) {
      return { id: i.id, text: i.text, v: Store.getDoc().shopping[i.id].v };
    });
    if (!gone.length) return;
    Store.removeShopping(ids);
    toast(gone.length === 1 ? "Removed “" + shorten(gone[0].text) + "”." : "Removed " + gone.length + " items.", 7000,
      { label: "Undo", run: function () { Store.restoreShopping(gone); } });
  }

  function addTyped() {
    var added = Store.addShopping(els.shoppingNew.value, Store.phoneRole());
    els.shoppingNew.value = "";
    if (added && added.was === "there") toast(added.text + " is already on the list.");
  }

  function renderShopping() {
    var list = Store.getShopping(), open = list.filter(function (i) { return !i.done; }), bought = list.filter(function (i) { return i.done; });
    els.shoppingCount.hidden = !open.length;
    els.shoppingCount.textContent = open.length;
    els.shoppingBtn.setAttribute("aria-label", "Shopping list, " + plural(open.length, "item") + " to buy");
    var a = document.activeElement;
    if (shopHold || (a && a.tagName === "TEXTAREA" && els.shoppingList.contains(a))) return;   // an item is being changed
    var h = open.map(shopRow).join("") || '<p class="shop-empty">Nothing to buy.</p>';
    if (bought.length) {
      h += '<div class="shop-head"><button class="text-btn" type="button" data-shop="bought" aria-expanded="' + boughtOpen + '">' + bought.length + " bought " + (boughtOpen ? "▾" : "▸") + "</button>" +
           (boughtOpen ? '<button class="text-btn" type="button" data-shop="clear">Clear</button>' : "") + "</div>";
      if (boughtOpen) h += bought.map(shopRow).join("");
    }
    draw(els.shoppingList, h);
  }

  function shopRow(i) {
    var who = i.done ? i.doneBy : i.by, id = esc(i.id);
    return '<div class="shop-row' + (i.done ? " bought" : "") + '" data-k="' + id + '"><button class="shop-tick" type="button" role="checkbox" data-shop="tick" data-id="' + id + '" aria-checked="' + i.done +
           '" aria-label="' + esc(i.text) + ', bought"><span>' + (i.done ? "✓" : "") + '</span></button><div class="shop-text" data-text="' + esc(i.text) + '"><textarea rows="1" maxlength="120" autocomplete="off" enterkeyhint="done" data-id="' + id +
           '" aria-label="Change ' + esc(i.text) + '">' + esc(i.text) + "</textarea></div>" + (who && who !== Store.phoneRole() ? "<small>" + esc(Store.name(who)) + "</small>" : "") +
           '<button class="shop-x" type="button" data-shop="remove" data-id="' + id + '" aria-label="Remove ' + esc(i.text) + '">×</button></div>';
  }

  function wireRewards() {
    document.querySelectorAll('[data-close="rewards"]').forEach(function (b) {
      b.addEventListener("click", closeRewards);
    });
    els.rewardsBody.addEventListener("click", onRewardsClick);
  }

  function openRewards() {
    rewardsUI.confirmKey = null;
    rewardsUI.editing = false;
    renderRewards();
    els.rewardsSheet.hidden = false;
  }
  function closeRewards() { els.rewardsSheet.hidden = true; }

  function renderRewards() {
    resetCaches();
    var role = Store.phoneRole();
    var other = role === "me" ? "anna" : (role === "anna" ? "me" : null);
    var bal = balances();
    var team = teamInfo(currentMonday);
    var h = "";

    // Balances
    h += '<section class="card-group"><h3>Points to spend</h3><div class="balances">';
    Game.PEOPLE.forEach(function (p) {
      h += '<div class="balance" style="--c:' + colorVar(p) + '"><span class="who">' + esc(Store.name(p)) +
           (role === p ? ' <span class="you">You</span>' : "") + "</span><strong>" + bal[p] + "</strong>" +
           '<small>' + bal.life[p] + " earned in total</small></div>";
    });
    h += "</div></section>";

    // Team reward for the week on screen
    var pct = team.target ? Math.min(100, Math.round(team.total / team.target * 100)) : 0;
    h += '<section class="card-group"><h3>' + (isThisWeek() ? "This week" : "Week of " + fmtDate(currentMonday)) +
         " we are playing for</h3>";
    h += '<div class="goal-list">';
    teamRewards().forEach(function (r) {
      var sel = team.goal && team.goal.key === r.key;
      h += '<button class="goal ' + (sel ? "sel" : "") + '" type="button" data-act="goal" data-key="' + esc(r.key) + '"' +
           (sel ? ' aria-pressed="true"' : "") + ">" + (sel ? "✓ " : "") + esc(r.title) + "</button>";
    });
    if (!teamRewards().length) h += '<p class="hint">No team rewards yet. Add one below.</p>';
    h += "</div>";
    h += '<div class="team' + (team.full ? " full" : "") + '"><div class="team-head"><span>' +
         (!inGame() ? startText() : team.full ? "Unlocked. Enjoy it." : "Team points") + "</span><strong>" + (inGame() ? team.total + "/" + team.target : "") +
         '</strong></div><div class="bar"><div class="bar-fill" style="width:' + pct + '%"></div></div></div>';
    h += '<p class="hint">Fill the bar together. The target is the points of all core jobs this week.</p>';
    h += "</section>";

    // Shop
    h += '<section class="card-group"><h3>Personal rewards</h3>';
    if (!role) h += '<p class="hint">Choose whose phone this is in Settings to redeem rewards.</p>';
    h += '<ul class="shop">';
    personalRewards().forEach(function (r) {
      var afford = role && bal[role] >= r.cost;
      h += '<li class="shop-item" data-k="' + esc(r.key) + '">';
      h += '<div class="shop-main"><span class="shop-title">' + esc(r.title) + '</span><span class="cost">' + r.cost + " pts</span></div>";
      if (role && rewardsUI.confirmKey === r.key) {
        h += '<div class="confirm"><span>Spend ' + r.cost + " points on this?</span>" +
             '<button class="btn primary" type="button" data-act="redeem-yes" data-key="' + esc(r.key) + '">Yes, redeem</button>' +
             '<button class="btn ghost" type="button" data-act="redeem-no">Cancel</button></div>';
      } else if (role) {
        h += '<button class="btn small' + (afford ? " primary" : "") + '" type="button" data-act="redeem" data-key="' +
             esc(r.key) + '"' + (afford ? "" : " disabled") + ">" +
             (afford ? "Redeem" : "Need " + (r.cost - bal[role]) + " more") + "</button>";
      }
      h += "</li>";
    });
    h += "</ul></section>";

    // History
    var reds = Game.sortRedemptions(Store.getRedemptions());
    h += '<section class="card-group"><h3>Redeemed</h3>';
    if (!reds.length) h += '<p class="hint">Nothing redeemed yet.</p>';
    h += '<ul class="history">';
    reds.forEach(function (r) {
      var mine = role === r.who;
      // Synced values: never trust them as markup. Whitelist the role, force the cost to a number.
      var whoRole = (r.who === "me" || r.who === "anna") ? r.who : "both";
      var costNum = Number(r.cost) || 0;
      h += '<li class="hist' + (r.fulfilled ? " given" : "") + '" data-k="' + esc(r.key) + '" style="--c:' + colorVar(whoRole) + '">';
      h += '<div class="hist-main"><b>' + esc(r.title) + "</b><small>" + esc(Store.name(r.who)) + " · " + costNum + " pts · " +
           fmtDate(new Date(r.at || 0)) + (r.fulfilled ? " · given" : "") + "</small></div>";
      if (!r.fulfilled) {
        if (mine) {
          h += '<span class="waiting">Waiting for ' + esc(Store.name(other)) + "</span>" +
               '<button class="btn small ghost" type="button" data-act="cancel-redeem" data-id="' + esc(r.key) + '">Cancel</button>';
        } else {
          h += '<button class="btn small primary" type="button" data-act="fulfil" data-id="' + esc(r.key) + '">Mark given</button>';
        }
      } else if (!mine) {
        h += '<button class="btn small ghost" type="button" data-act="unfulfil" data-id="' + esc(r.key) + '">Undo</button>';
      }
      h += "</li>";
    });
    h += "</ul></section>";

    // Editing
    h += '<section class="card-group"><h3>Edit rewards</h3>';
    if (!rewardsUI.editing) {
      h += '<p class="hint">Change names and costs, remove rewards or add your own. Changes sync to both phones.</p>' +
           '<div class="row-btns"><button class="btn" type="button" data-act="edit-rewards">Edit rewards</button></div>';
    } else {
      h += "<h4>Team rewards</h4>";
      teamRewards().forEach(function (r) { h += rewardEditRow(r); });
      h += rewardAddRow("team");
      h += "<h4>Personal rewards</h4>";
      personalRewards().forEach(function (r) { h += rewardEditRow(r); });
      h += rewardAddRow("personal");
      h += '<div class="row-btns"><button class="btn" type="button" data-act="edit-rewards">Done editing</button></div>';
    }
    h += "</section>";

    draw(els.rewardsBody, h);
  }

  function rewardEditRow(r) {
    return '<div class="reward-edit" data-k="' + esc(r.key) + '" data-key="' + esc(r.key) + '" data-kind="' + r.kind + '">' +
      '<input type="text" class="rw-title" value="' + esc(r.title) + '" aria-label="Reward name" />' +
      (r.kind === "personal" ? '<input type="number" class="rw-cost" min="1" max="9999" inputmode="numeric" value="' + r.cost + '" aria-label="Cost in points" /><span class="pts-unit">pts</span>' : "") +
      '<button class="btn small" type="button" data-act="reward-save">Save</button>' +
      '<button class="btn small ghost danger" type="button" data-act="reward-delete" aria-label="Remove ' + esc(r.title) + '">Remove</button></div>';
  }

  function rewardAddRow(kind) {
    return '<div class="reward-edit add" data-k="add-' + kind + '" data-kind="' + kind + '">' +
      '<input type="text" class="rw-title" placeholder="New ' + (kind === "team" ? "team" : "personal") + ' reward" aria-label="New reward name" />' +
      (kind === "personal" ? '<input type="number" class="rw-cost" min="1" max="9999" inputmode="numeric" value="50" aria-label="Cost in points" /><span class="pts-unit">pts</span>' : "") +
      '<button class="btn small primary" type="button" data-act="reward-add">Add</button></div>';
  }

  function readRewardRow(row) {
    var kind = row.getAttribute("data-kind");
    var title = (row.querySelector(".rw-title").value || "").trim();
    var r = { kind: kind, title: title };
    if (kind === "personal") {
      var box = row.querySelector(".rw-cost"), cost = parseInt(box.value, 10);
      r.cost = cost > 0 ? cost : parseInt(box.defaultValue, 10) || 50;   // one that cannot be read leaves it as it was
    }
    return r;
  }

  function onRewardsClick(e) {
    var btn = e.target.closest("[data-act]");
    if (!btn || btn.disabled) return;
    var act = btn.getAttribute("data-act");
    var role = Store.phoneRole();

    if (act === "goal") {
      Store.setTeamGoal(Logic.stamp(currentMonday), btn.getAttribute("data-key"));
    } else if (act === "redeem") {
      rewardsUI.confirmKey = btn.getAttribute("data-key");
      renderRewards();
    } else if (act === "redeem-no") {
      rewardsUI.confirmKey = null;
      renderRewards();
    } else if (act === "redeem-yes") {
      var key = btn.getAttribute("data-key");
      var rw = personalRewards().filter(function (x) { return x.key === key; })[0];
      rewardsUI.confirmKey = null;
      if (!rw || !role) { renderRewards(); return; }
      if (balances()[role] < rw.cost) { toast("Not enough points yet."); renderRewards(); return; }
      Store.redeem(role, rw);
      toast("Redeemed: " + rw.title + ". " + Store.name(role === "me" ? "anna" : "me") + " will see it.");
    } else if (act === "fulfil" || act === "unfulfil") {
      Store.setRedemptionFulfilled(btn.getAttribute("data-id"), act === "fulfil");
    } else if (act === "cancel-redeem") {
      Store.cancelRedemption(btn.getAttribute("data-id"));
      toast("Cancelled. The points are back.");
    } else if (act === "edit-rewards") {
      rewardsUI.editing = !rewardsUI.editing;
      renderRewards();
    } else if (act === "reward-save") {
      var row = btn.closest(".reward-edit");
      var r = readRewardRow(row);
      if (!r.title) { toast("Give the reward a name."); return; }
      settle(row.querySelector(".rw-title"), r.title);
      if (r.cost) settle(row.querySelector(".rw-cost"), String(r.cost));
      Store.setReward(row.getAttribute("data-key"), r);
      toast("Reward saved.");
    } else if (act === "reward-delete") {
      Store.deleteReward(btn.closest(".reward-edit").getAttribute("data-key"));
      toast("Reward removed.");
    } else if (act === "reward-add") {
      var addRow = btn.closest(".reward-edit");
      var nr = readRewardRow(addRow);
      if (!nr.title) { toast("Give the reward a name."); return; }
      addRow.querySelectorAll("input").forEach(function (i) { i.value = i.defaultValue; });
      Store.setReward("rw-" + Date.now() + "-" + Math.floor(Math.random() * 1e6).toString(36), nr);
      toast("Reward added.");
    }
  }

  // ---------- add / edit chores ----------
  var editingKey = null, editingFrom = null;   // the chore in the form, and the form as it was when it opened

  var CADENCE_OPTIONS = [
    ["daily", "Every day"],
    ["weekly", "Weekly"],
    ["fortnightly", "Every 2 weeks"],
    ["monthly", "Monthly"],
    ["quarterly", "Every 3 months"]
  ];
  var DAY_OPTIONS = [["0", "Monday"], ["1", "Tuesday"], ["2", "Wednesday"], ["3", "Thursday"],
                     ["4", "Friday"], ["5", "Saturday"], ["6", "Sunday"]];
  var TIME_OPTIONS = [["anytime", "Anytime"], ["morning", "Morning"], ["midday", "Midday"], ["evening", "Evening"]];

  function wireChoreForm() {
    document.querySelectorAll('[data-close="chore"]').forEach(function (b) {
      b.addEventListener("click", closeChoreForm);
    });
    els.saveChoreBtn.addEventListener("click", saveChore);
    els.deleteChoreBtn.addEventListener("click", deleteChore);
    els.choreSchedule.addEventListener("change", updateDayRowVisibility);
    els.choreMinutes.addEventListener("input", updatePtsHint);
    // The fixed-time hint follows the days chosen in the form.
    [els.choreSchedule, els.choreDay, els.choreDays].forEach(function (el) { el.addEventListener("change", updateClockHint); });
  }

  function updateDayRowVisibility() {
    var daily = els.choreSchedule.value === "daily";
    els.choreDayRow.style.display = daily ? "none" : "";
    els.choreDaysRow.style.display = daily ? "" : "none";
  }

  function formMinutes() {
    var m = parseInt(els.choreMinutes.value, 10);
    return (m > 0) ? Math.min(m, 600) : Seed.DEFAULT_MINUTES;
  }

  function updatePtsHint() {
    els.chorePtsHint.textContent = "Worth " + plural(Game.points(formMinutes()), "point") + ".";
  }

  // The weekdays the chore in the form would run on, as the form stands now.
  function formDays() {
    if (els.choreSchedule.value === "daily") return selectedDays();
    return [parseInt(els.choreDay.value, 10) || 0];
  }

  // A built-in chore can have a fixed time on a weekday (seed `byDay`, applied in logic.js).
  // That time always wins on its day, so the form says which of the chosen days are fixed.
  function updateClockHint() {
    var el = els.choreClockHint;
    if (!el) return;   // an older cached index.html has no hint line
    var tpl = editingKey ? Store.getEffectiveTemplate(editingKey) : null;
    var days = formDays(), fixed = [];
    days.forEach(function (di) {
      var o = tpl && tpl.byDay && tpl.byDay[di];
      var t = o ? Logic.validTime(o.time) : null;
      if (t) fixed.push("On " + Seed.DAY_FULL[di] + " this chore is always at " + t + ".");
    });
    el.textContent = fixed.length
      ? fixed.join(" ") + (fixed.length < days.length ? " The time here is for the other days." : " The time here is not used.")
      : "";
    el.hidden = !fixed.length;
  }

  function fillSelect(sel, options, selected) {
    sel.innerHTML = options.map(function (o) {
      return '<option value="' + o[0] + '"' + (o[0] === selected ? " selected" : "") + ">" + esc(o[1]) + "</option>";
    }).join("");
  }

  function fillDays(days) {
    var on = Logic.validDays(days) || [0, 1, 2, 3, 4, 5, 6];
    els.choreDays.innerHTML = Seed.DAY_SHORT.map(function (d, i) {
      return '<label class="day-chip"><input type="checkbox" value="' + i + '"' + (on.indexOf(i) >= 0 ? " checked" : "") +
             " /><span>" + d + "</span></label>";
    }).join("");
  }

  function selectedDays() {
    var out = [];
    els.choreDays.querySelectorAll("input:checked").forEach(function (i) { out.push(+i.value); });
    return out;
  }

  // Who can be chosen. A built-in chore that takes turns ("alternate" in seed.js) also offers that, even after
  // it was given to one person or Both, so saving another change keeps the turns and they can be put back.
  function whoOptionsFor(tpl) {
    var options = ["both", "me", "anna"].map(function (role) { return [role, Store.name(role)]; });
    var turns = !!tpl && (tpl.defaultAssignee === "alternate" || Seed.TEMPLATES.some(function (t) {
      return t.key === editingKey && t.defaultAssignee === "alternate";
    }));
    if (turns) options.push(["alternate", "Take turns"]);
    return options;
  }

  function openChoreForm(key) {
    editingKey = key || null;
    var catOptions = Object.keys(Seed.CATEGORIES).map(function (k) { return [k, Seed.CATEGORIES[k].label]; });
    var tpl = editingKey ? Store.getEffectiveTemplate(editingKey) : null;
    var defaultDay = String(Logic.dayIndexOf(new Date()));
    els.choreSheetTitle.textContent = editingKey ? "Edit chore" : "New chore";
    els.choreTitle.value = tpl ? (tpl.title || "") : "";
    els.choreNotes.value = tpl ? (tpl.notes || "") : "";
    fillSelect(els.choreCategory, catOptions, tpl ? tpl.category : "cleaning");
    fillSelect(els.choreSchedule, CADENCE_OPTIONS, tpl ? (tpl.cadence || "weekly") : "weekly");
    fillSelect(els.choreDay, DAY_OPTIONS, tpl && typeof tpl.dayIndex === "number" ? String(tpl.dayIndex) : defaultDay);
    fillSelect(els.choreTime, TIME_OPTIONS, tpl ? (tpl.timeOfDay || "anytime") : "anytime");
    fillSelect(els.choreWho, whoOptionsFor(tpl), tpl ? tpl.defaultAssignee : "both");
    fillDays(tpl ? tpl.days : null);
    els.choreClock.value = tpl ? (Logic.validTime(tpl.time) || "") : "";
    els.choreMinutes.value = tpl ? Logic.minutesOf(tpl) : Seed.DEFAULT_MINUTES;
    els.choreCore.checked = tpl ? !!tpl.core : false;
    updatePtsHint();
    els.deleteChoreBtn.hidden = !editingKey;
    if (els.choreKindRow) els.choreKindRow.hidden = !!editingKey || !els.oneoffSheet;
    updateDayRowVisibility();
    updateClockHint();
    editingFrom = choreForm();

    els.choreSheet.hidden = false;
    setTimeout(function () { els.choreTitle.focus(); }, 50);
  }

  function closeChoreForm() { els.choreSheet.hidden = true; editingKey = null; }

  function slotForCadence(cadence) {
    var W = Logic.weekIndex(currentMonday);
    if (cadence === "fortnightly") return Logic.mod(W, 2);
    if (cadence === "monthly") return Logic.mod(W, 4);
    if (cadence === "quarterly") return Logic.mod(W, 13);
    return 0;
  }

  function isCustomKey(key) { return key && key.indexOf("custom-") === 0; }

  // What the form says, in the words a chore is kept in.
  function choreForm() {
    var days = els.choreSchedule.value === "daily" ? selectedDays() : [];
    return {
      title: (els.choreTitle.value || "").trim(),
      category: els.choreCategory.value,
      cadence: els.choreSchedule.value,
      dayIndex: parseInt(els.choreDay.value, 10) || 0,
      timeOfDay: els.choreTime.value,
      defaultAssignee: els.choreWho.value,
      notes: (els.choreNotes.value || "").trim() || null,
      time: Logic.validTime(els.choreClock.value),
      minutes: formMinutes(),
      core: !!els.choreCore.checked,
      days: days.length && days.length < 7 ? days : null
    };
  }

  // The names of what differs between a form as it is and as it was when it opened. Only that is saved, or a form
  // left open would undo what the other phone changed meanwhile.
  function changedIn(form, opened) {
    return Object.keys(form).filter(function (k) { return !opened || JSON.stringify(form[k]) !== JSON.stringify(opened[k]); });
  }

  function saveChore() {
    var form = choreForm(), changed = changedIn(form, editingFrom), was = editingKey, v = {};
    if (!form.title) { els.choreTitle.focus(); toast("Give the chore a name."); return; }
    if (form.cadence === "daily" && !selectedDays().length) { toast("Pick at least one day."); return; }

    if (was && !isCustomKey(was)) {
      // A built-in chore: only the changed fields are kept, as a synced override.
      // Cleared values are stored as "" or "none" (not null) so the clear survives sync.
      changed.forEach(function (f) { v[f] = form[f] !== null ? form[f] : f === "days" ? "none" : ""; });
      if (v.cadence) v.slot = slotForCadence(v.cadence);
      if (changed.length) Store.setTemplateEdit(was, v);
    } else {
      // One of their own is kept whole.
      var now = was ? Store.getCustomTemplate(was) : null;
      for (var k in now) { if (now.hasOwnProperty(k)) v[k] = now[k]; }
      if (!now) { v.locked = v.seasonal = false; changed = Object.keys(form); }
      changed.forEach(function (f) { if (form[f] === null) delete v[f]; else v[f] = form[f]; });
      if (changed.indexOf("cadence") >= 0) v.slot = slotForCadence(v.cadence);
      if (changed.length) Store.setCustomTemplate(was || "custom-" + Date.now() + "-" + Math.floor(Math.random() * 1e6).toString(36), v);
    }
    closeChoreForm();
    toast(was ? "Chore updated." : "Chore added.");
  }

  function deleteChore() {
    if (!editingKey) return;
    if (!confirm("Remove this chore from the plan? Chores that came with the app can be restored in Settings.")) return;
    if (isCustomKey(editingKey)) Store.deleteCustomTemplate(editingKey);
    else Store.removeTemplate(editingKey);    // remove a built-in chore (synced)
    closeChoreForm();
    toast("Chore removed.");
  }

  // ---------- add / edit one-off jobs ----------
  var editingOneoff = null, oneoffFrom = null;

  function wireOneoffForm() {
    if (!els.oneoffSheet) return;   // an older cached index.html has no one-off sheet
    document.querySelectorAll('[data-close="oneoff"]').forEach(function (b) {
      b.addEventListener("click", closeOneoffForm);
    });
    els.saveOneoffBtn.addEventListener("click", saveOneoff);
    els.deleteOneoffBtn.addEventListener("click", deleteOneoff);
    els.oneoffDueClear.addEventListener("click", function () { els.oneoffDue.value = ""; });
    els.oneoffMinutes.addEventListener("input", updateOneoffPts);
    // A new job can be switched between the two forms, keeping what was typed.
    if (els.choreKindRow) els.choreKindRow.addEventListener("click", function (e) {
      if (!e.target.closest('[data-kind="once"]')) return;
      var typed = els.choreTitle.value;
      closeChoreForm();
      openOneoffForm(null, typed);
    });
    els.oneoffKindRow.addEventListener("click", function (e) {
      if (!e.target.closest('[data-kind="repeat"]')) return;
      var typed = els.oneoffTitle.value;
      closeOneoffForm();
      openChoreForm(null);
      els.choreTitle.value = typed;
    });
  }

  function oneoffFormMinutes() {
    var m = parseInt(els.oneoffMinutes.value, 10);
    return (m > 0) ? Math.min(m, 600) : Seed.DEFAULT_MINUTES;
  }
  function updateOneoffPts() { els.oneoffPtsHint.textContent = "Worth " + plural(Game.points(oneoffFormMinutes()), "point") + "."; }

  function openOneoffForm(id, title) {
    if (!els.oneoffSheet) return;
    var j = id ? Store.getOneoffs().filter(function (x) { return x.id === id; })[0] : null;
    if (id && !j) return;
    editingOneoff = j ? j.id : null;
    els.oneoffSheetTitle.textContent = j ? "Edit one-off job" : "New one-off job";
    els.oneoffKindRow.hidden = !!j;
    els.oneoffTitle.value = j ? j.title : (title || "");
    els.oneoffDue.value = j && j.due ? j.due : "";
    fillSelect(els.oneoffWho, ["both", "me", "anna"].map(function (r) { return [r, Store.name(r)]; }), j ? j.who : "both");
    els.oneoffMinutes.value = j ? j.minutes : Seed.DEFAULT_MINUTES;
    els.oneoffNotes.value = j && j.notes ? j.notes : "";
    els.deleteOneoffBtn.hidden = !j;
    updateOneoffPts();
    oneoffFrom = oneoffForm();
    els.oneoffSheet.hidden = false;
    setTimeout(function () { els.oneoffTitle.focus(); }, 50);
  }

  function closeOneoffForm() { if (els.oneoffSheet) els.oneoffSheet.hidden = true; editingOneoff = null; }

  function oneoffForm() {
    return { title: (els.oneoffTitle.value || "").trim(), due: Logic.validIsoDay(els.oneoffDue.value), who: els.oneoffWho.value,
             minutes: oneoffFormMinutes(), notes: (els.oneoffNotes.value || "").trim() || null };
  }

  function saveOneoff() {
    var job = oneoffForm(), due = job.due, was = editingOneoff, change = {};
    if (!job.title) { els.oneoffTitle.focus(); toast("Give the job a name."); return; }
    if (els.oneoffDue.value && !due) { toast("That day could not be read."); return; }
    if (was) {
      changedIn(job, oneoffFrom).forEach(function (k) { change[k] = job[k]; });
      Store.changeOneoff(was, change);
    } else Store.addOneoff(job, Store.phoneRole());
    closeOneoffForm();
    toast(was ? "One-off job updated." : due ? "One-off job added for " + Logic.dayLabel(due) + "." : "One-off job added. It shows on today until it is ticked.");
  }

  function deleteOneoff() {
    if (!editingOneoff) return;
    if (!confirm("Remove this one-off job from both phones?")) return;
    Store.removeOneoff(editingOneoff);
    closeOneoffForm();
    toast("One-off job removed.");
  }

  // ---------- holiday days ----------
  var editingHoliday = null;   // "YYYY-MM-DD" of the day open in the sheet

  function wireHolidayForm() {
    if (!els.holidaySheet) return;   // an older cached index.html has no holiday sheet
    document.querySelectorAll('[data-close="holiday"]').forEach(function (b) {
      b.addEventListener("click", closeHolidayForm);
    });
    els.holidayOn.addEventListener("change", function () { els.holidayName.disabled = !els.holidayOn.checked; });
    els.saveHolidayBtn.addEventListener("click", saveHoliday);
    els.holidayName.addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); saveHoliday(); } });
  }

  function openHolidayForm(day) {
    if (!els.holidaySheet || !Logic.validIsoDay(day)) return;
    var h = Store.getHoliday(day), d = Logic.dateFromStamp(day.replace(/-/g, ""));
    editingHoliday = day;
    els.holidaySheetTitle.textContent = Seed.DAY_FULL[Logic.dayIndexOf(d)] + " " + fmtDate(d);
    els.holidayOn.checked = true;              // the 🎉 was pressed to mark the day, or to rename or take off a holiday
    els.holidayName.value = h && h.name ? h.name : "";
    els.holidayName.disabled = false;
    els.holidaySheet.hidden = false;
  }

  function closeHolidayForm() { if (els.holidaySheet) els.holidaySheet.hidden = true; editingHoliday = null; }

  function saveHoliday() {
    var day = editingHoliday, on = els.holidayOn.checked, was = day && Store.getHoliday(day);
    if (!day) return;
    Store.setHoliday(day, on, Store.phoneRole(), els.holidayName.value);
    closeHolidayForm();
    if (on && !was) toast(Logic.dayLabel(day) + " is a holiday: no house jobs.");
    else if (!on && was) toast(Logic.dayLabel(day) + " is not a holiday any more.");
  }

  // ---------- backup ----------
  function exportPlan() {
    var blob = new Blob([Store.exportJSON()], { type: "application/json" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = "LifeHQ-plan-" + Logic.stamp(Logic.mondayStart(new Date())) + ".json";
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    toast("Plan exported.");
  }
  function importPlan(e) {
    var file = e.target.files && e.target.files[0];
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      try { Store.importJSON(reader.result); toast("Plan imported."); }
      catch (err) { toast("Couldn't read that file."); }
      els.importFile.value = "";
    };
    reader.readAsText(file);
  }

  // ---------- helpers ----------
  function weekRangeLabel() {
    var end = Logic.dateForDayIndex(currentMonday, 6);
    return fmtDate(currentMonday) + " – " + fmtDate(end);
  }
  function fmtDate(d) { return d.getDate() + " " + MONTHS[d.getMonth()]; }
  function dayDateLabel(di) { return fmtDate(Logic.dateForDayIndex(currentMonday, di)); }

  function randomCode() {
    var words = ["roo", "oak", "fern", "moss", "wren", "sky", "pine", "dune", "bay", "elm"];
    var w = words[Math.floor(Math.random() * words.length)];
    var n = Math.floor(1000 + Math.random() * 9000);
    return w + "-" + n + "-" + Math.random().toString(36).slice(2, 6);
  }

  // `action` (optional) is a button on the message: { label, run }. While it shows, a plain message waits its turn.
  var toastTimer = null, toastAction = null, toastNext = null;
  function toast(msg, ms, action) {
    if (!msg) return;
    if (toastAction && !action) { toastNext = [msg, ms]; return; }
    toastAction = action || null;
    els.toast.innerHTML = "<span>" + esc(msg) + "</span>" + (action ? '<button type="button">' + esc(action.label) + "</button>" : "");
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, ms || 2400);
  }
  function hideToast() {
    var next = toastNext;
    clearTimeout(toastTimer);
    toastAction = toastNext = null;
    els.toast.hidden = true;
    if (next) toast(next[0], next[1]);
  }
  function onToastClick(e) {
    var action = toastAction;
    if (!action || !e.target.closest("button")) return;
    hideToast();
    action.run();
  }

  // ---------- new versions ----------
  // The service worker fetches a new version as a whole and keeps it waiting. The page moves on to it by itself
  // at a quiet moment: nothing touched since it was opened or came back, no sheet open, no message to answer.
  // Otherwise the new version is there the next time the app opens.
  var CHECK_MS = 3600000, RELOADED_KEY = "roohq.ui.reloadedAt";
  var touched = false, checkForNew = function () {};

  function keepUpToDate() {
    if (!("serviceWorker" in navigator) || (location.protocol !== "https:" && location.hostname !== "localhost")) return;
    var worker = navigator.serviceWorker, reg = null, checkedAt = Date.now();
    var hadOne = !!worker.controller, switched = false;

    function moveOn() {
      if (touched || openSheet() || toastAction) return;
      if (!switched) { if (hadOne && reg && reg.waiting) reg.waiting.postMessage("switch"); return; }
      try {   // whatever goes wrong, never reload over and over
        if (Date.now() - (+sessionStorage.getItem(RELOADED_KEY) || 0) < 60000) return;
        sessionStorage.setItem(RELOADED_KEY, Date.now());
      } catch (e) { return; }
      location.reload();
    }
    function watch(w) { if (w) w.addEventListener("statechange", function () { if (w.state === "installed") moveOn(); }); }

    ["pointerdown", "keydown"].forEach(function (name) { document.addEventListener(name, function () { touched = true; }, true); });
    worker.addEventListener("controllerchange", function () {
      if (hadOne) { switched = true; moveOn(); }
      hadOne = true;   // the first one ever is this same version
    });
    worker.register("service-worker.js", { updateViaCache: "none" }).then(function (r) {
      reg = r;
      watch(r.installing);
      r.addEventListener("updatefound", function () { watch(r.installing); });
      moveOn();
    }).catch(function () {});
    checkForNew = function () {
      moveOn();
      if (!reg || Date.now() - checkedAt < CHECK_MS) return;
      checkedAt = Date.now();
      reg.update().catch(function () {});
    };
  }

  RooHQ.App = { toast: toast };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})(window.RooHQ);
