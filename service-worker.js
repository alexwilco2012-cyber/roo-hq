/*
 * Life HQ service worker — keeps the app's own files so it opens at once, and offline.
 *
 * A version is one complete set. Change the number in CACHE with every change to the app: the browser then
 * fetches the whole new set in the background and keeps it waiting while the old set still serves the open
 * page. app.js says when to switch (see keepUpToDate). Files are never swapped one by one.
 */
var CACHE = "roohq-v25";
var ASSETS = [
  "./index.html", "./styles.css", "./manifest.webmanifest",
  "./js/firebase-config.js", "./js/seed.js", "./js/logic.js", "./js/game.js", "./js/merge.js",
  "./js/store.js", "./js/sync.js", "./js/app.js",
  "./icons/icon-192.png", "./icons/icon-512.png",
  "./icons/apple-touch-icon.png", "./icons/favicon-32.png"
];

// The two Firebase scripts js/sync.js asks for. The version is part of the address, so they never change and
// are kept from one version of the app to the next.
var LIBRARY_CACHE = "roohq-firebase-10.12.2";
var LIBRARY = "https://www.gstatic.com/firebasejs/10.12.2/";
var LIBRARY_FILES = [LIBRARY + "firebase-app-compat.js", LIBRARY + "firebase-database-compat.js"];

self.addEventListener("install", function (e) {
  e.waitUntil(
    caches.open(CACHE).then(function (c) {
      // Bypass the browser's HTTP cache so a new version never mixes old and new files. One failure fails the
      // whole set, and the browser tries again later.
      return c.addAll(ASSETS.map(function (u) { return new Request(u, { cache: "reload" }); }));
    }).then(function () { return caches.has("roohq-v24"); }).then(function (old) {
      // Version 24 swaps its files one by one and its page never says when to switch, so take over from it now.
      // Not needed once no phone can still have it: drop this step then.
      if (old) return self.skipWaiting();
    })
  );
});

self.addEventListener("message", function (e) { if (e.data === "switch") self.skipWaiting(); });

self.addEventListener("activate", function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      // Other apps at the same web address keep caches of their own.
      return Promise.all(keys.filter(function (k) { return /^roohq-/.test(k) && k !== CACHE && k !== LIBRARY_CACHE; })
        .map(function (k) { return caches.delete(k); }));
    })
  );
});

self.addEventListener("fetch", function (e) {
  if (e.request.method !== "GET") return;
  var href = e.request.url.split(/[?#]/)[0];
  if (LIBRARY_FILES.indexOf(href) >= 0) { e.respondWith(library(href)); return; }
  if (href === self.registration.scope) href += "index.html";
  if (!ASSETS.some(function (u) { return new URL(u, self.registration.scope).href === href; })) return;
  e.respondWith(caches.open(CACHE).then(function (c) { return c.match(href); }).then(function (kept) {
    return kept || fetch(e.request);
  }));
});

function library(href) {
  return caches.open(LIBRARY_CACHE).then(function (c) {
    return c.match(href).then(function (kept) {
      return kept || fetch(href, { mode: "cors", credentials: "omit" }).then(function (resp) {
        if (!resp.ok) return resp;
        return c.put(href, resp.clone()).catch(function () {}).then(function () { return resp; });
      });
    });
  });
}
