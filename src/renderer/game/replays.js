// AI racers drive real players' runs, taken from the replays people upload to the Happy Wheels
// server. A replay is only key presses, and old ones can drift in this game version (and crash
// halfway), so every candidate is simulated off-screen first; only a run that reaches the finish is
// used. The result is a recorded body track that the host streams like a player's.

import { Game } from './locate.js';
import { key } from '../names.js';
import { computeLayout, sampleBodies, hookCharacterEvents, MAX_BODIES } from './character.js';
import { readMapTags, summarizeTags } from './mapTags.js';
import { log } from '../log.js';

export const STEP_MS = 1000 / 30;     // the game steps its physics 30 times a second
const MAX_STEPS = 30 * 60 * 4;        // skip runs longer than 4 minutes
const COAST_STEPS = 45;               // keep recording briefly after the finish
const CHUNK_STEPS = 30;               // physics steps per slice, so the game stays responsive
const MAX_TRIES = 4;                  // candidate replays simulated per AI racer at most
const MAX_FALLBACK_TRIES = 2;         // of those, ones that aren't expected to play back exactly
const LEVEL_FALLBACK_FAILS = 3;       // after this many fail on a level, stop trying them there
const RELIABLE_VERSION = 1.98;        // replays from older game versions drift even on the same machine

/**
 * A replay plays back exactly when it was recorded on a computer with the same floating-point
 * "architecture" (the game's replay browser marks the others inaccurate) by a recent version of
 * the game: older versions had slightly different physics, so their runs drift and crash.
 */
function reliable(r) {
  const S = Game.Settings || {};
  return r.arch === String(S.architecture || '') && r.version >= RELIABLE_VERSION;
}
// The game's server (Cloudflare) blocks a whole connection for 24 hours, level loading included,
// after a burst (about 90 requests in 30 s did it; 45 in 10 s did not). AI racers stay far below that
// and stop completely if the server ever pushes back.
const REQUEST_GAP_MS = 500;
const LIMITS = [[60 * 1000, 15], [10 * 60 * 1000, 40]]; // [window, max requests]
const BUSY_COOLDOWN_MS = 10 * 60 * 1000;
// Requests run one at a time, so one that never answers would stall every later one (the lobby's
// map rules and Start race included): give up on it after this long.
const REQUEST_TIMEOUT_MS = 25000;

// 'mine' drives the host's own best run on the level (see runs.js).
export const DIFFICULTIES = ['easy', 'medium', 'hard', 'expert', 'mine'];
export const DIFFICULTY_NAMES = { easy: 'Easy', medium: 'Medium', hard: 'Hard', expert: 'Expert', mine: 'Your best' };

const siteURL = () => (Game.Settings && Game.Settings.siteURL) || 'https://totaljerkface.com/';

class ServerBusy extends Error {}

const BUSY_TEXT = 'the Happy Wheels server is refusing requests from this connection right now';
let requests = Promise.resolve();
const recent = []; // start times of requests in the longest window
let busyUntil = 0;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

function post(file, body, bytes = false) {
  const run = requests.then(async () => {
    if (performance.now() < busyUntil) throw new ServerBusy(BUSY_TEXT);
    for (;;) {
      const now = performance.now();
      while (recent.length && now - recent[0] > LIMITS[LIMITS.length - 1][0]) recent.shift();
      let wait = recent.length ? recent[recent.length - 1] + REQUEST_GAP_MS - now : 0;
      for (const [span, max] of LIMITS) {
        const inWindow = recent.filter((t) => now - t < span);
        if (inWindow.length >= max) wait = Math.max(wait, inWindow[inWindow.length - max] + span - now);
      }
      if (wait <= 0) break;
      await pause(wait);
    }
    recent.push(performance.now());
    try {
      const res = await fetch(siteURL() + file, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (res.status === 429) {
        const retry = Number(res.headers.get('Retry-After'));
        busyUntil = performance.now() + (Number.isFinite(retry) && retry > 0 ? retry * 1000 : BUSY_COOLDOWN_MS);
        throw new ServerBusy(BUSY_TEXT);
      }
      if (!res.ok) throw new Error(`The replay server answered ${res.status}`);
      return bytes ? new Uint8Array(await res.arrayBuffer()) : await res.text();
    } catch (e) {
      if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw new Error('The Happy Wheels server did not answer in time');
      throw e;
    }
  });
  requests = run.catch(() => {});
  return run;
}

/** Replays that never reached the finish are saved with the maximum length as their time. */
const unfinishedSteps = () => Math.min(MAX_STEPS, Number(Game.Settings && Game.Settings.maxReplayFrames) || 6000);

/** Replays uploaded for a level: { id, steps, character, version, arch, author }. */
async function listReplays(levelId, sort) {
  const text = await post('replay.hw', `action=get_all_by_level&level_id=${levelId | 0}&page=1&sortby=${sort}`);
  if (text.slice(0, 8).includes('failure')) return [];
  const doc = new DOMParser().parseFromString(text, 'text/xml');
  return [...doc.getElementsByTagName('rp')].map((e) => ({
    id: Number(e.getAttribute('id')),
    steps: Number(e.getAttribute('ct')),
    character: Number(e.getAttribute('pc')),
    version: Number(e.getAttribute('vr')) || 0,
    arch: String(e.getAttribute('ar') || ''),
    author: String(e.getAttribute('un') || '').slice(0, 32),
  })).filter((r) => r.id > 0 && r.steps > 0 && r.steps < unfinishedSteps() && Number.isInteger(r.character) && r.character >= 1 && r.character <= 11);
}

/** The game's level record (with the author id its loader needs). */
async function levelRecord(levelId) {
  const text = await post('get_level.hw', `action=get_level&level_id=${levelId | 0}`);
  const n = new DOMParser().parseFromString(text, 'text/xml').getElementsByTagName('lv')[0];
  if (!n) throw new Error('Level not found');
  const a = (k) => n.getAttribute(k);
  return new Game.LevelData(a('id'), a('ln'), a('ui'), a('un'), a('rg'), a('vs'), a('ps'), a('dp'), '', a('pc'), 1, 1, 1, a('dp'));
}

/** A replay's key presses, parsed by the game. */
async function downloadReplay(replayId, levelId) {
  const blob = await post('replay.hw', `action=get_cmb_records&replay_id=${replayId | 0}&level_id=${levelId | 0}`, true);
  if (blob.length < 8) throw new Error('Empty replay');
  const len = new DataView(blob.buffer, blob.byteOffset, blob.byteLength).getInt32(0);
  if (len <= 0 || len > blob.length - 4) throw new Error('Unexpected replay data');
  const { ByteArray, Buffer, ReplayData } = Game;
  const all = new ByteArray(Buffer.from(blob));
  all.readInt();
  const keys = new ByteArray();
  all.readBytes(keys, 0, len);
  const data = new ReplayData();
  data.byteArray = keys;
  return data;
}

/** Level and character art through the game's own loader (no play is counted). */
function loadLevel(record) {
  const S = Game.Settings;
  const hide = S.hideVehicle;
  return new Promise((resolve, reject) => {
    const loader = new Game.ContentLoader(record, 1, -1, false);
    const timer = setTimeout(() => reject(new Error('Timed out loading the level')), 30000);
    loader.addEventListener('complete', () => { clearTimeout(timer); resolve(loader); });
    loader.addEventListener('ioError', () => { clearTimeout(timer); reject(new Error('Could not download the level')); });
    loader.addEventListener('error', () => { clearTimeout(timer); reject(new Error(loader.errorString || 'Could not load the level')); });
    loader.load();
  }).then((loader) => {
    loader.__hwmpHideVehicle = !!S.hideVehicle;
    return loader;
  }).finally(() => { S.hideVehicle = hide; });
}

/** A simulation consumes the level's display objects: rebuild them from the downloaded data. */
function rebuildLevel(loader) {
  const S = Game.Settings;
  const hide = S.hideVehicle;
  return new Promise((resolve, reject) => {
    const done = () => { loader.removeEventListener('complete', done); resolve(); };
    loader.addEventListener('complete', done);
    try { loader.dataLoaded(); } catch (e) { loader.removeEventListener('complete', done); reject(e); }
  }).finally(() => { S.hideVehicle = hide; });
}

/** Level record + loader, cached per level. The level's #mp tags are read as soon as it loads. */
const loaders = new Map(); // levelId -> Promise<loader>
export function levelLoader(levelId) {
  let p = loaders.get(levelId);
  if (!p) {
    p = levelRecord(levelId).then(loadLevel).then((loader) => {
      try { loader.__hwmpMap = summarizeTags(readMapTags(loader.levelData, levelId)); } catch { loader.__hwmpMap = null; }
      return loader;
    });
    loaders.set(levelId, p);
    p.catch(() => loaders.delete(levelId));
    while (loaders.size > 6) loaders.delete(loaders.keys().next().value);
  }
  return p;
}

/**
 * A level's multiplayer map rules (see mapTags.js), or null if it has none. Level 1 is built into
 * the game and has none.
 */
export async function mapInfo(levelId) {
  if (!levelId || levelId === 1) return null;
  const loader = await levelLoader(levelId);
  return loader.__hwmpMap || null;
}

// ---- off-screen simulation ------------------------------------------------------------------------

// Stands in for sound handles while simulating: callers fade/stop the sounds they started.
const SILENT = new Proxy({}, {
  get: (_t, k) => (typeof k === 'symbol' || k === 'then' || k === 'soundChannel' ? undefined : () => SILENT),
  set: () => true,
});
const SOUND_METHODS = ['playSoundItem', 'playMusicItem', 'playSoundInstance', 'playPointSoundInstance', 'playAreaSoundInstance', 'playAreaSoundLoop', 'playAreaSoundLoopStatic', 'stopAllSounds', 'stopAreaSounds', 'systemMute', 'systemUnMute', 'step'];

/**
 * Runs `fn` with the hidden session as the game's current session (level objects look it up
 * globally) and every sound call silenced. The finish is detected through the "Victory" sound,
 * which the game plays for every way of completing a level, replays included.
 */
function inHiddenSession(sim, fn) {
  const S = Game.Settings;
  const sound = Game.SoundController && Game.SoundController.instance;
  const saved = { session: S.currentSession, character: S.characterIndex, hide: S.hideVehicle, level: S.levelIndex };
  const had = {};
  if (sound) {
    for (const n of SOUND_METHODS) {
      const k = key(n); // stubbed on the instance under the game's own name, and removed the same way
      had[n] = Object.prototype.hasOwnProperty.call(sound, k) ? sound[k] : undefined;
      sound[k] = n === 'playSoundItem'
        ? (name) => { if (name === 'Victory' && sim.finishStep < 0) sim.finishStep = sim.step; return SILENT; }
        : () => SILENT;
    }
  }
  try {
    if (sim.session) S.currentSession = sim.session;
    return fn();
  } finally {
    S.currentSession = saved.session;
    S.characterIndex = saved.character;
    S.hideVehicle = saved.hide;
    S.levelIndex = saved.level;
    if (sound) for (const n of SOUND_METHODS) { const k = key(n); if (had[n] === undefined) delete sound[k]; else sound[k] = had[n]; }
  }
}

/** Session.die without its global side effects (menu input mode, stopping every sound). */
function disposeHidden(sess) {
  const tryRun = (f) => { try { f(); } catch {} };
  tryRun(() => sess.removeEventListener('enterFrame', sess.runBind));
  const ch = sess._character;
  const lvl = sess._level;
  if (ch) { tryRun(() => ch.removeKeyListeners()); tryRun(() => ch.die()); }
  if (lvl) { tryRun(() => lvl.destroyRefs()); tryRun(() => lvl.die()); }
  tryRun(() => sess._particleController && sess._particleController.die());
  tryRun(() => sess._contactListener && sess._contactListener.die());
  tryRun(() => sess.m_world && sess.m_world.Destroy(true));
  tryRun(() => sess.replayProgressBar && sess.replayProgressBar.die());
  tryRun(() => sess._containerSprite && sess._containerSprite.destroy());
  tryRun(() => sess.destroy());
  sess._character = null; sess._level = null; sess.m_world = null; sess._replayData = null;
}

const nextSlice = () => new Promise((r) => setTimeout(r, 0));

let queue = Promise.resolve();
function exclusive(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

/**
 * Plays a replay off-screen. Returns the recorded run, or null if it doesn't reach the finish
 * (drifted, died, or never finished).
 */
async function simulate(loader, levelId, rp, replayData, cancelled) {
  const S = Game.Settings;
  const sim = { session: null, step: 0, finishStep: -1 }; // step: frame index being simulated
  let ch, layout, n, unhook, frames, samples, hideVehicle;
  const events = [];
  if (loader.__hwmpUsed) await rebuildLevel(loader);
  loader.__hwmpUsed = true;
  inHiddenSession(sim, () => {
    S.characterIndex = rp.character;
    S.hideVehicle = loader.__hwmpHideVehicle;
    S.levelIndex = levelId; // Session.setupLevel picks the built-in level 1 class from this
    loader.characterIndex = rp.character;
    loader.loadCharacterData();
    sim.session = new Game.ReplaySession(rp.version, loader.characterData, loader.levelData, loader.levelVersion, replayData, false);
    S.currentSession = sim.session;
    sim.session.create();
    sim.session.removeEventListener('enterFrame', sim.session.runBind);
    ch = sim.session.character;
    try { ch.removeKeyListeners(); } catch {}
    hideVehicle = !!loader.__hwmpHideVehicle;
    layout = computeLayout(ch).slice(0, MAX_BODIES);
    n = layout.length;
    unhook = hookCharacterEvents(ch, (path, method, args) => {
      if (events.length < 400) events.push({ step: sim.step, path, method, args: args.map((a) => (a === undefined ? null : a)) });
    });
  });
  const total = Math.min(sim.session.totalIterations, MAX_STEPS);
  const stride = n * 6;
  frames = new Float32Array((total + COAST_STEPS + 2) * stride);
  samples = new Float64Array(stride);
  sampleBodies(ch, layout, samples);
  frames.set(samples, 0);
  let steps = 0;
  let outcome = null;
  try {
    while (!outcome) {
      outcome = inHiddenSession(sim, () => {
        for (let i = 0; i < CHUNK_STEPS; i++) {
          sim.step = steps + 1;
          sim.session.update30fps();
          steps++;
          sampleBodies(ch, layout, samples);
          frames.set(samples, steps * stride);
          if (sim.finishStep >= 0) { if (steps >= sim.finishStep + COAST_STEPS) return 'finished'; }
          else if (ch.dead) return 'died';
          if (steps >= total + (sim.finishStep >= 0 ? COAST_STEPS : 1)) return sim.finishStep >= 0 ? 'finished' : 'ended';
        }
        return null;
      });
      if (!outcome && cancelled()) outcome = 'cancelled';
      if (!outcome) await nextSlice();
    }
  } finally {
    inHiddenSession(sim, () => { try { unhook(); } catch {} disposeHidden(sim.session); });
  }
  if (outcome !== 'finished') return { outcome };
  return {
    outcome,
    run: {
      replayId: rp.id, author: rp.author, character: rp.character, hideVehicle, layout, n,
      frames: frames.slice(0, (steps + 1) * stride), count: steps + 1,
      finishStep: sim.finishStep, events,
    },
  };
}

// ---- cache (IndexedDB) -----------------------------------------------------------------------------
// Verified runs, replays known not to work, and replay lists survive restarts, so levels raced
// before cost the server nothing. Keyed by game version: an update can change the physics.

const LIST_TTL_MS = 12 * 3600 * 1000;
const MAX_CACHED = 120;
let dbPromise = null;

function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open('hwmp-ai', 1);
        req.onupgradeneeded = () => req.result.createObjectStore('kv', { keyPath: 'key' }).createIndex('at', 'at');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch { resolve(null); }
    });
  }
  return dbPromise;
}

const cacheKey = (k) => `${(Game.Settings && Game.Settings.CURRENT_VERSION_STRING) || '?'}|${k}`;

async function cacheGet(k) {
  const d = await db();
  if (!d) return null;
  return new Promise((resolve) => {
    try {
      const r = d.transaction('kv').objectStore('kv').get(cacheKey(k));
      r.onsuccess = () => resolve(r.result || null);
      r.onerror = () => resolve(null);
    } catch { resolve(null); }
  });
}

async function cachePut(k, value) {
  const d = await db();
  if (!d) return;
  try {
    const st = d.transaction('kv', 'readwrite').objectStore('kv');
    st.put({ key: cacheKey(k), at: Date.now(), value });
    const count = st.count();
    count.onsuccess = () => {
      let extra = count.result - MAX_CACHED;
      if (extra <= 0) return;
      st.index('at').openCursor().onsuccess = (e) => {
        const c = e.target.result;
        if (!c || extra-- <= 0) return;
        c.delete();
        c.continue();
      };
    };
  } catch {}
}

// ---- choosing runs --------------------------------------------------------------------------------

const levels = new Map(); // levelId -> Promise<{ loader, newest, fastest, runs: Map(replayId -> run|null) }>

function levelEntry(levelId) {
  let p = levels.get(levelId);
  if (!p) {
    p = (async () => {
      const stored = await cacheGet(`lists2:${levelId}`);
      let lists = stored && Date.now() - stored.at < LIST_TTL_MS ? stored.value : null;
      if (!lists) {
        const [newest, fastest] = await Promise.all([listReplays(levelId, 'newest'), listReplays(levelId, 'completion_time')]);
        lists = { newest, fastest };
        cachePut(`lists2:${levelId}`, lists);
      }
      const entry = { loader: null, newest: lists.newest, fastest: lists.fastest, runs: new Map(), errors: new Set(), fallbackFails: 0 };
      entry.getLoader = () => levelLoader(levelId);
      return entry;
    })();
    levels.set(levelId, p);
    p.catch(() => levels.delete(levelId));
    while (levels.size > 6) levels.delete(levels.keys().next().value);
  }
  return p;
}

/**
 * Candidate replays for a difficulty, best first.
 *
 * A replay plays back exactly only on a computer with the same floating-point "architecture" as
 * the one it was recorded on (the game's replay browser marks the others inaccurate); replays from
 * other machines or older game versions often drift off course. So replays are grouped by how
 * likely they are to work, and each difficulty takes a position within the best group: Expert its
 * fastest run, Hard a quick one, Medium a typical one, Easy a slow one. Later groups are fallbacks.
 */
const DIFFICULTY_POSITION = { expert: 0, hard: 0.25, medium: 0.5, easy: 0.8 };

function candidates(entry, difficulty) {
  const byId = new Map();
  for (const r of [...entry.fastest, ...entry.newest]) byId.set(r.id, r);
  const pool = [...byId.values()];
  const tier = (r) => (reliable(r) ? 0 : 1);
  const q = DIFFICULTY_POSITION[difficulty] ?? 0.5;
  const newestIds = new Set(entry.newest.map((r) => r.id));
  const out = [];
  for (let t = 0; t <= 1; t++) {
    const group = pool.filter((r) => tier(r) === t);
    if (!group.length) continue;
    // Positions come from recent uploads when there are enough (the fastest list is all speedruns).
    const recent = group.filter((r) => newestIds.has(r.id));
    const sample = (recent.length >= 5 && difficulty !== 'expert' ? recent : group).map((r) => r.steps).sort((a, b) => a - b);
    const target = sample[Math.round(q * (sample.length - 1))];
    out.push(...group.sort((a, b) => Math.abs(Math.log(a.steps / target)) - Math.abs(Math.log(b.steps / target))));
  }
  return out;
}

/**
 * Finds a working run for an AI racer. `exclude` holds replay ids other racers already use.
 * Returns null if this level has no replay that works in this game version.
 */
export async function findRun(levelId, difficulty, { exclude = new Set(), cancelled = () => false, timeoutMs = 20000 } = {}) {
  const deadline = performance.now() + timeoutMs;
  const entry = await levelEntry(levelId);
  let tries = 0;
  let fallbackTries = 0;
  for (const rp of candidates(entry, difficulty)) {
    if (cancelled()) return null;
    if (exclude.has(rp.id) || entry.errors.has(rp.id)) continue;
    if (!entry.runs.has(rp.id)) {
      const stored = await cacheGet(`run:${levelId}:${rp.id}`);
      if (stored) entry.runs.set(rp.id, stored.value);
    }
    if (entry.runs.has(rp.id)) {
      const known = entry.runs.get(rp.id);
      if (known) return known;
      continue;
    }
    if (tries >= MAX_TRIES || performance.now() > deadline) break;
    const fallback = !reliable(rp);
    if (fallback && (fallbackTries >= MAX_FALLBACK_TRIES || entry.fallbackFails >= LEVEL_FALLBACK_FAILS)) break;
    tries++;
    if (fallback) fallbackTries++;
    let result = null;
    try {
      const [data, loader] = await Promise.all([downloadReplay(rp.id, levelId), entry.getLoader()]);
      result = await exclusive(() => simulate(loader, levelId, rp, data, () => cancelled() || performance.now() > deadline + 5000));
    } catch (e) {
      if (e instanceof ServerBusy) { log.warn('AI: the replay server is rate limiting; giving up for now'); throw e; }
      entry.errors.add(rp.id);
      log.warn(`AI: replay ${rp.id} could not be simulated:`, e && e.message, String((e && e.stack) || '').split('\n').slice(1, 7).join(' | '));
    }
    if (result && result.outcome === 'cancelled') return null;
    const run = result && result.run;
    log.info(`AI: replay ${rp.id} v${rp.version}${fallback ? ' (fallback)' : ''} by ${rp.author} (${difficulty}) ${run ? `finishes in ${(run.finishStep * STEP_MS / 1000).toFixed(2)}s` : `rejected (${result ? result.outcome : 'error'})`}`);
    // Remember the verdict unless something went wrong along the way (network, cancelled).
    if (!run && fallback && result && result.outcome !== 'cancelled') entry.fallbackFails++;
    if (result && (run || result.outcome === 'died' || result.outcome === 'ended')) {
      entry.runs.set(rp.id, run || null);
      cachePut(`run:${levelId}:${rp.id}`, run || null);
    }
    if (run) return run;
  }
  return null;
}
