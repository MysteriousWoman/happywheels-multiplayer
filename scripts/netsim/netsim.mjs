// Network simulation: several players run the real lobby/race logic (src/renderer/net/race.js)
// over a fake Steam lobby that can drop chosen messages, on virtual time, with a stand-in for the
// game. Checks that races work and that messages lost while a connection was down get repaired.
// No game or Steam needed.
//   npm run test:net
//   node scripts/netsim/netsim.mjs lostStart     (one scenario; SIM_LOG=lostStart prints its log)
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Bundle the code under test first (before time is faked below).
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const outDir = path.join(root, 'out', 'netsim');
const esbuild = createRequire(import.meta.url)('esbuild');
for (const [entry, out] of [['src/renderer/net/race.js', 'race.mjs'], ['src/renderer/net/protocol.js', 'protocol.mjs']]) {
  esbuild.buildSync({
    entryPoints: [path.join(root, entry)], outfile: path.join(outDir, out), bundle: true, format: 'esm', platform: 'neutral',
    define: { __DEV__: 'false' }, loader: { '.css': 'text', '.svg': 'text' }, logLevel: 'warning',
  });
}
const bundle = (name) => import(pathToFileURL(path.join(outDir, name)).href);

const realImmediate = (fn) => setImmediate(fn);
const realLog = console.log.bind(console);

// ---- virtual time ---------------------------------------------------------------------------------
let now = 0;
let seq = 0;
const timers = new Map();
const handle = (id) => ({ id, unref() { return this; }, ref() { return this; }, refresh() { return this; }, hasRef: () => true, [Symbol.toPrimitive]: () => id });
globalThis.setTimeout = (fn, ms, ...a) => { const id = ++seq; timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn, a, every: 0 }); return handle(id); };
globalThis.setInterval = (fn, ms, ...a) => { const id = ++seq; const every = Math.max(1, Number(ms) || 0); timers.set(id, { at: now + every, fn, a, every }); return handle(id); };
globalThis.clearTimeout = (h) => { if (h != null) timers.delete(typeof h === 'object' ? h.id : h); };
globalThis.clearInterval = globalThis.clearTimeout;
// AbortSignal.timeout on virtual time too.
AbortSignal.timeout = (ms) => { const c = new AbortController(); setTimeout(() => c.abort(new DOMException('timed out', 'TimeoutError')), ms); return c.signal; };
// The level/replay server: offline by default; 'hang' never answers (honours the abort signal).
let serverMode = 'offline';
globalThis.fetch = (url, opts = {}) => new Promise((resolve, reject) => {
  fetchCalls++;
  if (serverMode === 'offline') { reject(new TypeError('Failed to fetch')); return; }
  const sig = opts.signal;
  if (sig) sig.addEventListener('abort', () => reject(sig.reason));
});
let fetchCalls = 0;
Object.defineProperty(performance, 'now', { value: () => now, configurable: true });
Date.now = () => 1.7e12 + now;
const flush = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => realImmediate(r)); };
async function advance(ms) {
  const end = now + ms;
  for (;;) {
    await flush();
    let best = null;
    for (const [id, t] of timers) if (t.at <= end && (!best || t.at < best[1].at || (t.at === best[1].at && id < best[0]))) best = [id, t];
    if (!best) break;
    const [id, t] = best;
    now = Math.max(now, t.at);
    if (t.every) t.at += t.every; else timers.delete(id);
    try { t.fn(...t.a); } catch (e) { realLog('timer threw', e); }
  }
  now = end;
  await flush();
}

// ---- browser globals the race code touches ----------------------------------------------------------
const store = new Map();
globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
globalThis.window = { addEventListener() {}, hwmp: undefined };
const logLines = [];
console.log = (...a) => logLines.push(a.map(String).join(' '));
console.warn = (...a) => logLines.push(`WARN ${a.map(String).join(' ')}`);

const { Multiplayer } = await bundle('race.mjs');
const { decodeCtrl, T } = await bundle('protocol.mjs');

// ---- fake Steam lobby + P2P -------------------------------------------------------------------------
class Hub {
  constructor() { this.lobby = null; this.tx = new Map(); this.drops = []; this.dropped = []; this.latency = 20; }
  info() { const l = this.lobby; return l ? { id: l.id, owner: l.owner, members: l.members.slice(), limit: 8, data: { ...l.data } } : null; }
  push() { const info = this.info(); for (const m of this.lobby.members) setTimeout(() => this.tx.get(m).updateCb?.(JSON.parse(JSON.stringify(info))), 5); }
  create(id, opts) { this.lobby = { id: '109775240000000001', owner: id, members: [id], data: { ...(opts.data || {}) } }; this.push(); return this.info(); }
  join(id) { this.lobby.members.push(id); this.push(); return this.info(); }
  leave(id) {
    const l = this.lobby; if (!l) return;
    l.members = l.members.filter((m) => m !== id);
    setTimeout(() => this.tx.get(id).updateCb?.(null), 5);
    if (l.owner === id && l.members.length) l.owner = l.members[0];
    this.push();
  }
  deliver(from, to, bytes, reliable) {
    const l = this.lobby;
    if (!l || !l.members.includes(from) || !l.members.includes(to)) return;
    const msg = bytes[0] === T.CTRL ? decodeCtrl(bytes) : null;
    for (const rule of this.drops) {
      if (rule(from, to, msg, bytes)) { this.dropped.push({ from, to, t: msg ? msg.t : bytes[0] }); return; }
    }
    const copy = bytes.slice();
    setTimeout(() => this.tx.get(to).packetCb?.(from, copy), this.latency);
  }
}

function makeTx(hub, id, name) {
  const tx = { modVersion: '0.2.2', packetCb: null, updateCb: null, failCb: null };
  tx.self = async () => ({ steamId: id, name });
  tx.net = {
    send: (targets, bytes, reliable) => { for (const t of targets) hub.deliver(id, t, bytes, reliable); },
    onPacket: (cb) => { tx.packetCb = cb; },
    onConnectFail: (cb) => { tx.failCb = cb; },
    stats: async () => ({}),
  };
  tx.lobby = {
    create: async (opts) => hub.create(id, opts),
    join: async () => hub.join(id),
    leave: async () => hub.leave(id),
    list: async () => [],
    info: async () => hub.info(),
    setData: async (d) => { hub.setDataCalls = (hub.setDataCalls || 0) + 1; if (hub.lobby && hub.lobby.owner === id) Object.assign(hub.lobby.data, d); return true; },
    setJoinable: async () => true,
    invite: async () => {},
    pendingInvite: async () => null,
    onUpdate: (cb) => { tx.updateCb = cb; },
    onInviteAccepted: () => {},
  };
  hub.tx.set(id, tx);
  return tx;
}

// ---- fake game bridge ---------------------------------------------------------------------------------
function makeBridge() {
  const listeners = {};
  const b = {
    ready: true, frozen: false, raceMode: false, collisions: false, ghostAlpha: 0.45, session: null, sessionSerial: 0,
    layout: ['chestBody'], puppets: new Map(), puppetSpecs: new Map(), pendingLoad: null, spectating: null, restartMode: 'checkpoint',
    loadedLevel: 0, loads: [], menuReturns: 0, setPuppetCalls: [], stateCount: new Map(), events: [],
    now: () => performance.now(),
    on(evt, fn) { (listeners[evt] ||= []).push(fn); },
    emit(evt, ...a) { for (const f of listeners[evt] || []) f(...a); },
    gameVersion: () => '1.99.3',
    characterNames: () => Array.from({ length: 11 }, (_, i) => `C${i + 1}`),
    mapTags: () => null,
    resetMapProgress() {},
    setFrozen(v) { b.frozen = !!v; },
    setCollisions(v) { b.collisions = !!v; },
    spectate() {},
    clearPuppets() { b.puppetSpecs.clear(); b.puppets.clear(); },
    removePuppet(id) { b.puppetSpecs.delete(id); b.puppets.delete(id); },
    setPuppet(id, spec) { b.puppetSpecs.set(id, { spec, events: [] }); b.setPuppetCalls.push(id); if (b.session) b.puppets.set(id, {}); },
    puppetState(id) { b.stateCount.set(id, (b.stateCount.get(id) || 0) + 1); },
    puppetEvent(id, path, method) { b.events.push([id, method]); },
    setPuppetGhost() {},
    setPuppetFree() { return null; },
    localCharacterInfo: () => ({ characterIndex: 1, hideVehicle: false, layout: ['chestBody'], levelId: b.loadedLevel }),
    featuredLevels: async () => [11, 12, 13, 14, 15].map((id) => ({ id, name: `Level ${id}` })),
    returnToMenu() { b.session = null; b.menuReturns++; b.emit('exitedToMenu'); },
    loadLevel(id) {
      b.loads.push(id);
      return new Promise((resolve) => setTimeout(() => {
        b.loadedLevel = id; b.session = { character: {} }; b.sessionSerial++;
        for (const pid of b.puppetSpecs.keys()) b.puppets.set(pid, {});
        b.emit('sessionStart', b.session, b.sessionSerial);
        resolve(b.session);
      }, 150));
    },
  };
  // Physics steps while in a level.
  setInterval(() => { if (b.session) b.emit('step', b.session); }, 33);
  return b;
}

// ---- scenarios --------------------------------------------------------------------------------------
async function setup(names = ['Host', 'Ann', 'Bob'], { before, server = 'offline' } = {}) {
  timers.clear();
  serverMode = server;
  const hub = new Hub();
  if (before) before(hub);
  const players = [];
  for (const [i, name] of names.entries()) {
    const id = `7656119800000000${i + 1}`;
    const tx = makeTx(hub, id, name);
    const bridge = makeBridge();
    const mp = new Multiplayer(tx, bridge);
    await mp.start();
    players.push({ id, name, tx, bridge, mp });
  }
  await players[0].mp.create();
  for (const p of players.slice(1)) { await advance(50); await p.mp.join(hub.lobby.id); }
  await advance(1500);
  return { hub, players, host: players[0], guests: players.slice(1) };
}

// Drop only the first matching message (a connection dropped once, then came back).
const once = (rule) => { let used = false; return (...a) => { if (used || !rule(...a)) return false; used = true; return true; }; };
const isCtrl = (t) => (from, to, msg) => !!msg && msg.t === t;
const fromTo = (a, b, pred) => (from, to, msg, bytes) => from === a.id && to === b.id && pred(from, to, msg, bytes);

async function startRace(host) {
  host.mp.setLevel({ id: 11, name: 'Level 11' });
  await advance(200);
  host.mp.startRace();
  await advance(3000); // load, spawn, ready → start
}

let failures = 0;
function check(name, ok, detail = '') {
  realLog(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  ${detail}`}`);
  if (!ok) failures++;
}

const scenarios = {
  async baseline() {
    const { host, guests, players } = await setup();
    check('everyone sees everyone', players.every((p) => p.mp.players.size === 3), players.map((p) => p.mp.players.size).join(','));
    await startRace(host);
    await advance(5000);
    check('everyone racing', players.every((p) => p.mp.phase === 'racing' && !p.bridge.frozen), players.map((p) => `${p.mp.phase}/${p.bridge.frozen}`).join(' '));
    check('puppets for the others', players.every((p) => p.bridge.puppetSpecs.size === 2));
    for (const p of players) p.bridge.emit('levelComplete');
    await advance(2000);
    check('results everywhere', players.every((p) => p.mp.phase === 'results'), players.map((p) => p.mp.phase).join(','));
    check('three finish times everywhere', players.every((p) => Object.keys(p.mp.race.finishes).length === 3));
    host.mp.backToLobby();
    await advance(1000);
    check('back in the lobby', players.every((p) => p.mp.phase === 'lobby' && !p.mp.race), players.map((p) => p.mp.phase).join(','));
  },

  async lostStart() {
    const { hub, host, guests } = await setup();
    const [ann] = guests;
    hub.drops.push(once(fromTo(host, ann, isCtrl('start'))));
    await startRace(host);
    await advance(8000);
    check("lost 'start': dropped", hub.dropped.some((d) => d.t === 'start'));
    check("lost 'start': guest still gets going", ann.mp.phase === 'racing' && !ann.bridge.frozen && ann.mp.race.goAt === host.mp.race.goAt, `${ann.mp.phase} frozen=${ann.bridge.frozen}`);
  },

  async lostResults() {
    const { hub, host, guests, players } = await setup();
    const [ann] = guests;
    hub.drops.push(once(fromTo(host, ann, isCtrl('results'))));
    await startRace(host);
    await advance(4000);
    for (const p of players) p.bridge.emit('levelComplete');
    await advance(6000);
    check("lost 'results': dropped", hub.dropped.some((d) => d.t === 'results'));
    check("lost 'results': guest shows results", ann.mp.phase === 'results', ann.mp.phase);
  },

  async lostBackToLobby() {
    const { hub, host, guests, players } = await setup();
    const [ann] = guests;
    hub.drops.push(once(fromTo(host, ann, isCtrl('backToLobby'))));
    await startRace(host);
    await advance(4000);
    host.mp.backToLobby();
    await advance(6000);
    check("lost 'backToLobby': dropped", hub.dropped.some((d) => d.t === 'backToLobby'));
    check("lost 'backToLobby': guest back in the lobby", ann.mp.phase === 'lobby' && !ann.mp.race && ann.bridge.menuReturns > 0, `${ann.mp.phase} race=${!!ann.mp.race} menu=${ann.bridge.menuReturns}`);
    check("lost 'backToLobby': others unaffected", players.every((p) => p.mp.phase === 'lobby'));
  },

  async lostLoad() {
    const { hub, host, guests } = await setup();
    const [ann] = guests;
    hub.drops.push(once(fromTo(host, ann, isCtrl('load'))));
    host.mp.setLevel({ id: 11, name: 'Level 11' });
    await advance(200);
    host.mp.startRace();
    await advance(10000);
    check("lost 'load': dropped", hub.dropped.some((d) => d.t === 'load'));
    check("lost 'load': guest loads the level anyway", ann.bridge.loads.includes(11) && ann.mp.race && ann.mp.race.id === host.mp.race.id, `loads=${ann.bridge.loads} race=${ann.mp.race && ann.mp.race.id}`);
    check("lost 'load': guest races", ann.mp.phase === 'racing' && ann.bridge.raceMode && !ann.bridge.frozen, `${ann.mp.phase}`);
    check("lost 'load': host sees the guest racing", ['racing', 'ready'].includes(host.mp.players.get(ann.id).status), host.mp.players.get(ann.id).status);
  },

  async lostNextLoad() {
    // The guest is on the results screen of race 1 and misses race 2's load.
    const { hub, host, guests, players } = await setup();
    const [ann] = guests;
    await startRace(host);
    await advance(4000);
    for (const p of players) p.bridge.emit('levelComplete');
    await advance(2000);
    hub.drops.push(once(fromTo(host, ann, isCtrl('load'))));
    host.mp.startRace();
    await advance(10000);
    check("lost next 'load': guest is in race 2", ann.mp.race && ann.mp.race.id === host.mp.race.id && ann.mp.phase === 'racing', `${ann.mp.race && ann.mp.race.id} vs ${host.mp.race.id} ${ann.mp.phase}`);
  },

  async lostHelloReply() {
    const { hub, players } = await setup(['Host', 'Ann', 'Bob'], {
      before: (h) => { const t0 = now; h.drops.push((from, to, msg) => !!msg && msg.t === 'hello' && to === '76561198000000003' && from === '76561198000000001' && now - t0 < 4000); },
    });
    await advance(8000);
    const [host, , bob] = players;
    check('lost hello: dropped', hub.dropped.some((d) => d.t === 'hello'));
    check('lost hello: Bob lists the host', bob.mp.players.has(host.id), [...bob.mp.players.keys()].join(','));
  },

  async lostSpawnToPeer() {
    const { hub, host, guests } = await setup();
    const [ann, bob] = guests;
    hub.drops.push(once(fromTo(ann, bob, isCtrl('spawn'))));
    await startRace(host);
    await advance(8000);
    check('lost spawn: dropped', hub.dropped.some((d) => d.t === 'spawn'));
    check("lost spawn: Bob gets Ann's racer", bob.bridge.puppetSpecs.has(ann.id) && (bob.bridge.stateCount.get(ann.id) || 0) > 10, `spec=${bob.bridge.puppetSpecs.has(ann.id)} states=${bob.bridge.stateCount.get(ann.id) || 0}`);
  },

  async damageOnce() {
    const { hub, host, guests } = await setup();
    const [ann, bob] = guests;
    hub.drops.push(once(fromTo(ann, bob, isCtrl('spawn'))));
    await startRace(host);
    await advance(300);
    ann.bridge.emit('localEvent', '', 'neckBreak', [5]);
    await advance(8000);
    const count = () => bob.bridge.events.filter(([id, m]) => id === ann.id && m === 'neckBreak').length;
    check("re-sent damage: Bob's copy of Ann is damaged once", count() === 1, `${count()} times`);
    const builds = bob.bridge.setPuppetCalls.filter((id) => id === ann.id).length;
    ann.mp.resendSpawnTo(bob.id); // a repeat Bob doesn't need (it crossed his request)
    await advance(1000);
    check('repeat spawn: racer not rebuilt', bob.bridge.setPuppetCalls.filter((id) => id === ann.id).length === builds);
    check('repeat spawn: damage not applied again', count() === 1, `${count()} times`);
    const hostCount = host.bridge.events.filter(([id, m]) => id === ann.id && m === 'neckBreak').length;
    check('live damage reached the host once', hostCount === 1, `${hostCount}`);
  },

  async lostSpawnToHost() {
    const { hub, host, guests } = await setup();
    const [ann] = guests;
    hub.drops.push(once(fromTo(ann, host, isCtrl('spawn'))));
    host.mp.setLevel({ id: 11, name: 'Level 11' });
    await advance(200);
    const t0 = host.mp.clock.now();
    host.mp.startRace();
    await advance(12000);
    // Without the repair the host waits for the 30 s ready timeout.
    const after = host.mp.race.goAt - t0;
    check("lost spawn to host: dropped", hub.dropped.some((d) => d.t === 'spawn'));
    check("lost spawn to host: race still starts promptly", host.mp.phase === 'racing' && after < 10000, `${host.mp.phase} GO ${Math.round(after)} ms after start`);
  },

  async lostFinish() {
    const { hub, host, guests, players } = await setup();
    const [ann] = guests;
    hub.drops.push(once(fromTo(ann, host, isCtrl('finish'))));
    await startRace(host);
    await advance(4000);
    ann.bridge.emit('levelComplete');
    await advance(6000);
    check("lost finish: dropped", hub.dropped.some((d) => d.t === 'finish'));
    check("lost finish: host has Ann's time", host.mp.race.finishes[ann.id] === ann.mp.race.finishes[ann.id], `${host.mp.race.finishes[ann.id]} vs ${ann.mp.race.finishes[ann.id]}`);
  },

  async lostDnf() {
    const { hub, host, guests } = await setup(['Host', 'Ann']);
    const [ann] = guests;
    host.mp.setMode('survival');
    hub.drops.push(once(fromTo(ann, host, isCtrl('dnf'))));
    await startRace(host);
    await advance(3000);
    ann.bridge.returnToMenu(); // Ann leaves the race
    await advance(6000);
    check('lost dnf: dropped', hub.dropped.some((d) => d.t === 'dnf'));
    check('lost dnf: host knows Ann left', host.mp.race && host.mp.race.dnf.has(ann.id), [...(host.mp.race ? host.mp.race.dnf : [])].join(','));
  },

  async quietKeyframes() {
    const { hub, guests } = await setup();
    const [ann] = guests;
    let renders = 0;
    ann.mp.subscribe(() => { renders++; });
    const before = hub.setDataCalls || 0;
    await advance(30000);
    check('idle lobby: keyframes cause no re-renders', renders === 0, `${renders} renders`);
    check('idle lobby: no repeated Steam lobby data writes', (hub.setDataCalls || 0) === before, `${(hub.setDataCalls || 0) - before} writes`);
  },

  async serverHangs() {
    const { host, players } = await setup(['Host', 'Ann'], { server: 'hang' });
    host.mp.setLevel({ id: 21, name: 'Level 21' });
    await advance(200);
    host.mp.startRace();
    await advance(5000);
    check('server never answers: still waiting at first', host.mp.phase === 'lobby' && host.mp.settings.mapState === 'loading', `${host.mp.phase} ${host.mp.settings.mapState}`);
    await advance(40000);
    check('server never answers: the race starts after the request times out', ['loading', 'countdown', 'racing'].includes(host.mp.phase) && players.every((p) => p.mp.race), `${host.mp.phase} map=${host.mp.settings.mapState} fetches=${fetchCalls}`);
  },

  async hostLeavesMidRace() {
    const { hub, host, guests } = await setup();
    const [ann, bob] = guests;
    await startRace(host);
    await advance(3000);
    const raceId = ann.mp.race.id;
    await host.mp.leave();
    await advance(8000);
    check('host left: Ann is the host now', ann.mp.isHost && bob.mp.hostId === ann.id, `${ann.mp.isHost} ${bob.mp.hostId}`);
    check('host left: the race goes on for both', [ann, bob].every((p) => p.mp.race && p.mp.race.id === raceId && p.mp.phase === 'racing' && p.bridge.raceMode), [ann, bob].map((p) => `${p.mp.phase}/${p.mp.race && p.mp.race.id}`).join(' '));
    ann.bridge.emit('levelComplete');
    bob.bridge.emit('levelComplete');
    await advance(4000);
    check('host left: results for both', [ann, bob].every((p) => p.mp.phase === 'results' && Object.keys(p.mp.race.finishes).length === 2), [ann, bob].map((p) => p.mp.phase).join(','));
  },

  async connectFail() {
    const { host, guests, players } = await setup();
    const [ann] = guests;
    ann.tx.failCb(host.id);
    host.tx.failCb(ann.id);
    await advance(3000);
    check('connection failure: still in step', players.every((p) => p.mp.players.size === 3 && p.mp.phase === 'lobby'));
  },
};

const only = process.argv[2];
for (const [name, fn] of Object.entries(scenarios)) {
  if (only && name !== only) continue;
  logLines.length = 0;
  try { await fn(); } catch (e) { check(`${name} (threw)`, false, e && e.stack); }
  if (process.env.SIM_LOG === name) realLog(logLines.join('\n'));
}
realLog(failures ? `${failures} check(s) failed` : 'all checks passed');
process.exit(failures ? 1 : 0);
