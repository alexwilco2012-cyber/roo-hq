// A stand-in for the Firebase Realtime Database and the part of its web library that js/sync.js uses. It copies
// the behaviour that matters when a phone goes offline:
//  - a write made while offline is held, shows at once on the phone that made it, and is sent when the
//    connection is back, whatever has changed since
//  - on reconnecting, a value event only comes if the shared copy changed while the phone was away
//  - .info/connected turns true before any changed value arrives
// Nothing here goes near the network.

const copy = (x) => (x === undefined ? null : JSON.parse(JSON.stringify(x)));

function put(data, path, value) {
  const parts = path.split("/").filter(Boolean), last = parts.pop();
  let node = data;
  for (const p of parts) node = node[p] = node[p] || {};
  if (value === null) delete node[last]; else node[last] = copy(value);
}
const get = (data, path) => path.split("/").filter(Boolean).reduce((n, p) => (n == null ? null : n[p]), data) ?? null;

export function makeServer() {
  return {
    data: {},
    log: [],              // every write that reached the server, in order: { phone, path, up }
    refuse: () => false,  // (up) -> true to turn a write down, as the security rules would
    slowReads: false,     // true: reads are not answered until answerReads()
    waiting: [],
    clients: new Set(),
    answerReads() { this.slowReads = false; this.waiting.splice(0).forEach((f) => f()); }
  };
}

// The `firebase` a phone's page would have. `net.up` is that phone's real connection; call net.set() to change
// it. `later(fn)` runs fn a moment later, as an answer from the server would arrive.
export function makeFirebase(server, net, later, phone) {
  function makeApp() {
    let wanted = true, linked = false, dead = false;
    const held = [];             // writes the server has not answered: { path, up, resolve, reject }
    const listeners = [];        // { path, cb, info, known, seen }
    const view = (path) => {     // what this phone believes: the last known server value with its held writes on top
      const l = listeners.find((x) => x.path === path && x.known);
      const data = {};
      if (l && l.seen !== null) put(data, path, l.seen);
      held.forEach((w) => Object.entries(w.up).forEach(([k, v]) => put(data, w.path + "/" + k, v)));
      return get(data, path);
    };
    const tell = (l) => {
      const now = JSON.stringify(view(l.path));
      if (l.told === now) return;
      l.told = now;
      l.cb({ val: () => JSON.parse(now) });
    };
    const client = {
      changed() { if (linked) listeners.filter((l) => !l.info).forEach((l) => later(() => read(l))); }
    };
    server.clients.add(client);

    function read(l) {
      if (!linked || !net.up || dead || !listeners.includes(l)) return;
      const answer = () => {
        if (!linked || !net.up || dead || !listeners.includes(l)) return;
        l.seen = copy(get(server.data, l.path));
        l.known = true;
        tell(l);
      };
      if (server.slowReads) server.waiting.push(answer); else answer();
    }
    function send(w) {
      later(() => {
        if (!linked || !net.up || dead || !held.includes(w)) return;
        const no = server.refuse(w.up);
        if (!no) {
          Object.entries(w.up).forEach(([k, v]) => put(server.data, w.path + "/" + k, v));
          server.log.push({ phone, path: w.path, up: copy(w.up) });
          listeners.filter((l) => l.known).forEach((l) => { l.seen = copy(get(server.data, l.path)); });
        }
        held.splice(held.indexOf(w), 1);
        listeners.filter((l) => l.known).forEach(tell);
        if (no) w.reject(Object.assign(new Error("refused"), { code: "PERMISSION_DENIED" })); else w.resolve();
        if (!no) server.clients.forEach((c) => { if (c !== client) c.changed(); });
      });
    }
    function link() {
      const on = wanted && net.up && !dead;
      if (on === linked) return;
      linked = on;
      listeners.filter((l) => l.info).forEach((l) => l.cb({ val: () => linked }));
      if (!on) return;
      listeners.filter((l) => !l.info).forEach((l) => later(() => read(l)));
      held.slice().forEach(send);
    }
    net.watch(() => later(link));
    later(link);

    return {
      database: () => ({
        ref: (path) => {
          if (path !== ".info/connected" && /[.#$\[\]]/.test(path)) throw new Error("Reference path is not valid");
          return {
            on(event, cb) {
              const l = { path, cb, info: path === ".info/connected", known: false, seen: null, told: undefined };
              listeners.push(l);
              if (l.info) cb({ val: () => linked }); else if (linked) later(() => read(l));
            },
            off() { for (let i = listeners.length; i--;) if (listeners[i].path === path) listeners.splice(i, 1); },
            update(up) {
              return new Promise((resolve, reject) => {
                const w = { path, up: copy(up), resolve, reject };
                held.push(w);
                listeners.filter((l) => l.known && l.path === path).forEach(tell);
                if (linked) send(w);
              });
            }
          };
        },
        goOffline() { wanted = false; link(); },
        goOnline() { wanted = true; later(link); }
      }),
      delete: () => { dead = true; linked = false; server.clients.delete(client); return Promise.resolve(); }
    };
  }

  const apps = [];
  const firebase = {
    apps,
    initializeApp(config, name) {
      if (apps.some((a) => a.name === (name || "[DEFAULT]"))) throw new Error("app/duplicate-app");
      const app = makeApp();
      app.name = name || "[DEFAULT]";
      apps.push(app);
      return app;
    },
    database: () => apps[0].database()
  };
  return firebase;
}

export function makeNet() {
  const watchers = [];
  return {
    up: true,
    watch(f) { watchers.push(f); },
    set(up) { this.up = up; watchers.forEach((f) => f()); },
    cut() { this.up = false; }     // gone, but the open connection has not noticed yet
  };
}
