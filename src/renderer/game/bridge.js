// High-level control of the game for the race logic: load a level by id, freeze everyone at the
// start line, detect restarts / finishes, and keep remote puppets in sync with the local world.

import { log } from '../log.js';
import { on as onHook, state as hookState, libs, markWrapper } from '../hooks.js';
import { adopt, key } from '../names.js';
import { Game } from './locate.js';
import { takeMapTags, finishLinePoints } from './mapTags.js';
import { computeLayout, hookCharacterEvents, characterTree, bodiesOf } from './character.js';
import { Puppet, makeContactFilter } from './puppets.js';

const listeners = {};
const UNARMED_ALPHA = 0.7;
const PICK_TIMEOUT_MS = 180000; // a player choosing a character in the game's menu
const ARM_AFTER_STEPS = 15; // half a second apart at 30 Hz
function emit(evt, ...a) { for (const f of listeners[evt] || []) { try { f(...a); } catch (e) { log.error('bridge listener', evt, e); } } }

export const bridge = {
  ready: false,
  frozen: false,
  raceMode: false,
  collisions: false,
  ghostAlpha: 0.45,
  session: null,         // current race-eligible session (not replay/menu)
  sessionSerial: 0,      // increments on every session start (restarts included)
  layout: [],
  puppets: new Map(),    // peerId -> Puppet
  puppetSpecs: new Map(),// peerId -> { spec, events: [] } used to rebuild after local restarts
  now: () => performance.now(),
  pendingLoad: null,
  spawnSlot: null,       // our index among the racers, for maps with several #mp spawn points
  checkpoint: null,      // where R respawns us this race (a #mp checkpoint, level pixels)
  restartMode: 'checkpoint', // what R does in races: 'checkpoint' | 'start' | 'off'
  course: { lap: 1, nextCp: 0, reached: new Set(), done: false },
  runSessions: 0,        // sessions started this race (the first is the start, the rest restarts)
  deadReported: false,
  spectating: null,      // racer id the camera follows instead of us

  on(evt, fn) { (listeners[evt] ||= []).push(fn); return () => { listeners[evt] = listeners[evt].filter((f) => f !== fn); }; },

  screen() {
    const app = Game.app;
    if (!app) return 'loading';
    if (app.editor) return 'editor';
    if (app.sessionController) return this.session ? 'session' : 'loading-level';
    if (app.mainMenu) return 'menu';
    return 'other';
  },

  /** Tags of the level we're racing on (see mapTags.js), or null. */
  mapTags() {
    const L = this.session && this.session.level;
    return (L && L.__hwmpTags) || null;
  },

  /** New race (or solo run): spawn slot for maps with start positions, a fresh course. */
  resetMapProgress(slot, { restart = 'checkpoint' } = {}) {
    this.spawnSlot = slot == null || slot < 0 ? null : slot;
    this.checkpoint = null;
    this.restartMode = ['checkpoint', 'start', 'off'].includes(restart) ? restart : 'checkpoint';
    this.course = newCourse();
    this.runSessions = 0;
    this.deadReported = false;
    this.spectating = null;
  },

  /** Where we are on this map's course: { lap, laps, cp, total, ordered, done, progress }. */
  courseInfo() { return courseInfo(this.mapTags()); },

  /** Follow another racer with the camera (null: back to our own character). */
  spectate(id) {
    const s = this.session;
    const cam = s && s.camera;
    if (!cam || !s.character) return false;
    if (id == null) {
      cam.focus = s.character.cameraFocus;
      if (this.__secondFocus !== undefined) { cam.secondFocus = this.__secondFocus; this.__secondFocus = undefined; }
      this.spectating = null;
      return true;
    }
    const p = this.puppets.get(id);
    const body = p && p.character && p.character.cameraFocus;
    if (!body) return false;
    if (this.__secondFocus === undefined) this.__secondFocus = cam.secondFocus;
    cam.secondFocus = null;
    cam.focus = body;
    this.spectating = id;
    return true;
  },

  /** Name of the level being played (from the game's level record), or ''. */
  levelName() {
    try {
      const ctl = Game.app && Game.app.sessionController;
      const o = ctl && ctl.levelDataObject;
      return o && o.name ? String(o.name) : '';
    } catch { return ''; }
  },

  characterNames() { return (Game.Settings?.characterNames || []).slice(); },

  gameVersion() { return String(Game.Settings?.CURRENT_VERSION_STRING || ''); },

  /** Featured levels from the game's own list (fetched once per launch; failures retry). */
  featuredLevels() {
    if (!this.featuredPromise) {
      const F = Game.FeaturedLevels;
      if (!F) return Promise.reject(new Error('The game is still starting, try again in a moment'));
      this.featuredPromise = Promise.resolve(F.featuredLevels()).then((list) => {
        if (!list || !list.length) throw new Error('The featured level list is unavailable (offline?)');
        return list.map(levelInfo);
      });
      this.featuredPromise.catch(() => { this.featuredPromise = null; });
    }
    return this.featuredPromise;
  },

  /**
   * Player-made levels from totaljerkface.com, same query as the game's level browser.
   * mode: 'all' | 'name' | 'author'; sort: 'rating' | 'plays' | 'newest' | 'oldest';
   * uploaded: 'today' | 'week' | 'month' | 'anytime'. Returns { levels, pages }.
   */
  async playerLevels({ mode = 'all', sort = 'rating', uploaded = 'anytime', page = 1, term = '' } = {}) {
    const form = new URLSearchParams();
    form.set('action', mode === 'name' ? 'search_by_name' : mode === 'author' ? 'search_by_user' : 'get_all');
    form.set('page', String(Math.max(1, page | 0)));
    form.set('sortby', sort);
    form.set('uploaded', uploaded);
    if (mode !== 'all') form.set('sterm', String(term).slice(0, 60));
    return queryLevels(form);
  },

  /** One level's details by id, or null if it doesn't exist. */
  async levelById(id) {
    const form = new URLSearchParams();
    form.set('action', 'get_level');
    form.set('level_id', String(id | 0));
    const { levels } = await queryLevels(form);
    return levels[0] || null;
  },

  /**
   * Leaves whatever the player is doing and loads `levelId`; resolves once the session starts.
   * pick: on levels that let players choose, show the game's own character menu (characterIndex
   * is what it starts on) instead of going straight in.
   */
  loadLevel(levelId, { characterIndex = 1, pick = false, timeoutMs = 45000 } = {}) {
    const app = Game.app;
    if (!app) return Promise.reject(new Error('Game is still starting'));
    if (app.editor) return Promise.reject(new Error('Close the level editor to join the race'));
    if (this.pendingLoad) this.pendingLoad.reject(new Error('superseded'));
    return new Promise((resolve, reject) => {
      let timer = null;
      const p = {
        levelId: Number(levelId),
        characterIndex,
        pick,
        picking: false,
        /** (Re)starts the time limit: `ms` from now. */
        wait: (ms) => {
          clearTimeout(timer);
          timer = setTimeout(() => { if (this.pendingLoad === p) { this.pendingLoad = null; reject(new Error('Timed out loading the level')); } }, ms);
        },
        resolve: (s) => { clearTimeout(timer); resolve(s); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      };
      p.wait(timeoutMs);
      this.pendingLoad = p;
      try {
        leaveSessionController(app);
        wrapLevelLoadComplete(app);
        app.openDeepLink({ kind: 'level', id: p.levelId });
        if (app.mainMenu) { // a popup blocked the deep link; go around it
          app.closeMainMenu();
          app.loadLevelByID(p.levelId);
        }
      } catch (e) {
        this.pendingLoad = null;
        p.reject(e);
      }
    });
  },

  returnToMenu() {
    const app = Game.app;
    if (app) leaveSessionController(app);
  },

  restart() {
    const app = Game.app;
    const ctl = app && app.sessionController;
    if (ctl && this.session) ctl.restartLevel();
  },

  setFrozen(v) { this.frozen = !!v; },

  /** In the game's character menu, on the way into a race. */
  get picking() { return !!(this.pendingLoad && this.pendingLoad.picking && !this.session); },

  /**
   * Start and finish of the level being played, in physics units: { start: {x, y}, finishes: [{x, y}] },
   * or null if the level has no finish we can find. Finish lines are the map's #mp finish, the
   * level's Finish Line items, or the end of a built-in level.
   */
  track() {
    const s = this.session;
    const L = s && s.level;
    if (!L) return null;
    if (L.__hwmpTrack !== undefined) return L.__hwmpTrack;
    const start = L.__hwmpStart;
    if (!start) return null; // not placed yet
    const scale = L.m_physScale || s.m_physScale || 30;
    const m = (p) => ({ x: p.x / scale, y: p.y / scale });
    let finishes = [];
    try {
      const tags = L.__hwmpTags;
      if (tags && tags.finishes.length) finishes = tags.finishes.map(m);
      if (!finishes.length) finishes = finishLinePoints(L.shapeGuide).map(m);
      if (!finishes.length) {
        const end = L[key('endBlock')];
        const box = end && end[key('aabb')];
        if (box && box.lowerBound && box.upperBound) finishes = [{ x: (box.lowerBound.x + box.upperBound.x) / 2, y: (box.lowerBound.y + box.upperBound.y) / 2 }];
      }
    } catch (e) { log.warn('finding the finish', e); }
    L.__hwmpTrack = finishes.length ? { start: m(start), finishes } : null;
    return L.__hwmpTrack;
  },

  /** Where a racer is now, in physics units: our own (id null) or another racer's. */
  racerPosition(id) {
    const s = this.session;
    if (!s) return null;
    const ch = id == null ? s.character : this.puppets.get(id)?.character;
    const body = ch && !ch.dead && ch.cameraFocus;
    if (!body) return null;
    try { const c = body.GetWorldCenter(); return { x: c.x, y: c.y }; } catch { return null; }
  },

  localCharacterInfo() {
    const S = Game.Settings;
    const s = this.session;
    return { characterIndex: S ? S.characterIndex : 1, hideVehicle: !!(S && S.hideVehicle), layout: this.layout.slice(), levelId: S ? S.levelIndex : 0, version: s ? s.version : 0 };
  },

  // ---- puppets -------------------------------------------------------------------------------

  /** spec: { characterIndex, hideVehicle, layout } */
  setPuppet(peerId, spec) {
    this.removePuppet(peerId);
    this.puppetSpecs.set(peerId, { spec, events: [] });
    if (this.session) this.spawnPuppet(peerId);
  },

  spawnPuppet(peerId) {
    const entry = this.puppetSpecs.get(peerId);
    if (!entry || !this.session || !this.session.m_world) return null;
    const p = new Puppet(this.session, entry.spec);
    p.ghost = !!entry.ghost;
    p.alpha = this.collisions && !p.ghost ? UNARMED_ALPHA : this.ghostAlpha;
    try {
      p.spawn();
    } catch (e) {
      log.error('failed to spawn puppet', e);
      try { p.destroy(true); } catch {}
      return null;
    }
    this.puppets.set(peerId, p);
    for (const ev of entry.events) p.applyEvent(ev.path, ev.method, ev.args);
    // Rebuilt after our own restart: carry on from where the racer was (no flash at the start
    // line while the next update arrives), and back under physics if it was (an AI racer
    // tumbling after a hit or rolling to a stop after its run) once it's been put in place.
    if (entry.snapshots) { p.snapshots = entry.snapshots; entry.snapshots = null; }
    if (entry.free) p.freeAfterPose = true;
    return p;
  },

  removePuppet(peerId, forget = true) {
    const p = this.puppets.get(peerId);
    if (p) {
      if (!forget) { const entry = this.puppetSpecs.get(peerId); if (entry) entry.snapshots = p.snapshots; }
      p.destroy(!!(this.session && this.session.m_world));
      this.puppets.delete(peerId);
    }
    if (forget) this.puppetSpecs.delete(peerId);
  },

  clearPuppets() { for (const id of [...this.puppetSpecs.keys()]) this.removePuppet(id); },

  /** Remote player restarted: rebuild their puppet fresh (intact body, at the start). */
  resetPuppet(peerId) {
    const entry = this.puppetSpecs.get(peerId);
    if (!entry) return;
    entry.events = [];
    entry.free = false;
    this.removePuppet(peerId, false);
    entry.snapshots = null; // from before their restart
    if (this.session) this.spawnPuppet(peerId);
  },

  puppetState(peerId, t, data) {
    const p = this.puppets.get(peerId);
    if (p) p.pushSnapshot(t, data);
  },

  /** A racer that should no longer be solid to anyone (an AI racer that finished its race). */
  setPuppetGhost(peerId, on) {
    const entry = this.puppetSpecs.get(peerId);
    if (entry) entry.ghost = !!on;
    const p = this.puppets.get(peerId);
    if (!p) return;
    p.ghost = !!on;
    p.setAlpha(on || !this.collisions ? this.ghostAlpha : p.armed ? 1 : UNARMED_ALPHA);
    if (this.session && this.session.m_world && !this.session.m_world.m_lock) p.refilter([...p.shapes]);
  },

  /** Host AI driver: let a racer's puppet tumble under physics (free) or follow snapshots again. */
  setPuppetFree(peerId, free, push) {
    const entry = this.puppetSpecs.get(peerId);
    if (entry) entry.free = !!free;
    const p = this.puppets.get(peerId);
    if (!p || !this.session || !this.session.m_world || this.session.m_world.m_lock) return null;
    p.freeAfterPose = false;
    p.setFree(free);
    if (free && push) p.kick(push.nx, push.ny, push.impulse);
    return p;
  },

  puppetEvent(peerId, path, method, args) {
    const entry = this.puppetSpecs.get(peerId);
    if (!entry) return;
    if (entry.events.length < 256) entry.events.push({ path, method, args });
    const p = this.puppets.get(peerId);
    if (p) p.applyEvent(path, method, args);
  },

  setCollisions(on) {
    this.collisions = !!on;
    for (const p of this.puppets.values()) {
      p.resetArming();
      p.setAlpha(this.collisions && !p.ghost ? UNARMED_ALPHA : this.ghostAlpha);
    }
  },
};

// ---- hooks into game classes -------------------------------------------------------------------

/** POSTs to the level server like the game's browser does and parses its XML answer. */
async function queryLevels(form) {
  const base = (Game.Settings && Game.Settings.siteURL) || 'https://totaljerkface.com/';
  // A string body: the game's request forwarding can't stream form objects.
  let text;
  try {
    const res = await fetch(`${base}get_level.hw`, { method: 'POST', body: form.toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`The level server answered ${res.status}`);
    text = await res.text();
  } catch (e) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw new Error('The level server did not answer in time');
    throw e;
  }
  if (text.slice(0, 8).includes('failure')) {
    if (text.includes('not_found') || text.includes('no_level')) return { levels: [], pages: 1 };
    throw new Error('The level server could not run that search');
  }
  const doc = new DOMParser().parseFromString(text, 'text/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('Unexpected answer from the level server');
  const root = doc.documentElement;
  const LD = Game.LevelData;
  const levels = [...doc.getElementsByTagName('lv')].map((n) => {
    const a = (k) => n.getAttribute(k);
    const uc = n.getElementsByTagName('uc')[0];
    const comments = uc ? uc.textContent : '';
    if (LD) {
      try { return levelInfo(new LD(a('id'), a('ln'), a('ui'), a('un'), a('rg'), a('vs'), a('ps'), a('dp'), comments, a('pc'), 1, 1, 1, a('dp'))); } catch {}
    }
    return { id: Number(a('id')), name: String(a('ln') || ''), author: String(a('un') || ''), character: Number(a('pc')) || 0, forceChar: Number(a('pc')) > 0, rating: 0, votes: Number(a('vs')) || 0, plays: Number(a('ps')) || 0, comments: '', created: 0 };
  }).filter((l) => l.id > 0);
  return { levels, pages: Math.max(1, Number(root.getAttribute('pp')) || 1) };
}

/** Plain summary of the game's level record. */
function levelInfo(l) {
  const created = l.created instanceof Date && !Number.isNaN(l.created.getTime()) ? l.created.getTime() : 0;
  return {
    id: Number(l.id), name: String(l.name || ''), author: String(l.author_name || ''),
    character: Number(l.character) || 0, forceChar: !!l.forceChar,
    rating: Number(l.average_rating) || 0, votes: Number(l.votes) || 0, plays: Number(l.plays) || 0,
    comments: String(l.comments || '').slice(0, 400), created,
  };
}

function isRaceEligible(session) {
  return session && !session.isReplay && !session.isMenu && !session.isEditorTest;
}

function markLocalShapes(session) {
  const ch = session.character;
  if (!ch) return;
  for (const [, c] of characterTree(ch)) {
    for (const k of Object.keys(c)) {
      const b = c[k];
      if (b && b.m_xf && typeof b.GetShapeList === 'function' && !b.__hwmpPuppet) {
        b.__hwmpLocal = true;
        for (let s = b.GetShapeList(); s; s = s.m_next) s.__hwmpLocal = true;
      }
    }
  }
}

/**
 * Other racers exist only as copies in our level: they must never be found by the level's own area
 * searches either. Mines and bombs look for everything around them when they go off (world.Query,
 * which the contact filter doesn't see) and push it and blow its limbs off, so a mine we set off
 * would maul the copies of racers who never touched it.
 */
function hidePuppetsFromQueries(World) {
  const P = World && World.prototype;
  if (!P || P.__hwmpQuery || typeof P.Query !== 'function') return;
  P.__hwmpQuery = true;
  const query = P.Query;
  P.Query = markWrapper(function (aabb, shapes, maxCount) {
    const n = query.call(this, aabb, shapes, maxCount);
    if (!bridge.puppets.size || !Array.isArray(shapes) || !(n > 0)) return n;
    let kept = 0;
    for (let i = 0; i < n; i++) {
      const sh = shapes[i];
      if (!(sh && (sh.__hwmpPuppet || (sh.m_body && sh.m_body.__hwmpPuppet)))) shapes[kept++] = sh;
    }
    if (kept !== n) {
      if (shapes.length === n) shapes.length = kept;
      else for (let i = kept; i < n; i++) shapes[i] = undefined;
    }
    return kept;
  }, query);
}

function installContactFilter(session) {
  const world = session.m_world;
  hidePuppetsFromQueries(libs.b2World);
  if (!world || world.__hwmpFilter) return;
  const def = world.m_contactFilter;
  world.m_contactFilter = makeContactFilter(def, {
    isLocalShape: (s) => s.__hwmpLocal === true || !!(s.m_body && s.m_body.__hwmpLocal),
    collisions: () => bridge.collisions,
  });
  world.__hwmpFilter = true;
}

// ---- multiplayer map tags: spawns, checkpoints, laps -----------------------------------------
const CHECKPOINT_RADIUS = 3; // meters

function newCourse() { return { lap: 1, nextCp: 0, reached: new Set(), done: false }; }

/**
 * How a map's course works. Maps with a custom finish (#mp finish) or laps take their checkpoints
 * in order, and so do maps whose checkpoints are all numbered; on other maps checkpoints are just
 * respawn points, touched in any order. laps: 0 means the level's own finish counts.
 */
export function courseOf(tags) {
  if (!tags) return { laps: 0, ordered: false };
  const laps = tags.rules.laps || (tags.finishes.length ? 1 : 0);
  const ordered = laps > 0 || (tags.checkpoints.length > 0 && tags.checkpoints.every((c) => c.order != null));
  return { laps, ordered };
}

function courseInfo(tags) {
  const c = bridge.course;
  const { laps, ordered } = courseOf(tags);
  const total = tags ? tags.checkpoints.length : 0;
  const cp = ordered ? c.nextCp : c.reached.size;
  // One number that grows as a racer gets further (for rankings when a race ends early).
  const progress = c.done ? 1e6 : ordered ? (c.lap - 1) * (total + 1) + c.nextCp : c.reached.size;
  return { lap: c.lap, laps, cp, total, ordered, done: c.done, progress };
}

/** In races: start at our #mp spawn point, or at the last checkpoint after pressing R. */
function startPointFor(session) {
  const L = session._level;
  if (!L) return null;
  // Read the tags the first time this level asks for its start point, before it's built.
  if (L.__hwmpTags === undefined) L.__hwmpTags = takeMapTags(L, Game.Settings && Game.Settings.levelIndex);
  const tags = L.__hwmpTags;
  if (bridge.checkpoint && bridge.restartMode === 'checkpoint') return bridge.checkpoint;
  if (tags && tags.spawns.length && bridge.spawnSlot != null) return tags.spawns[bridge.spawnSlot % tags.spawns.length];
  return null;
}

/**
 * A restart puts the character back where it was first created; to respawn at a checkpoint,
 * move it (vehicle and all) from there to the checkpoint.
 */
function moveToCheckpoint(session) {
  const L = session.level;
  const cp = bridge.checkpoint;
  const start = L && L.__hwmpStart;
  if (!cp || !start || !session.m_world) return;
  const scale = L.m_physScale || session.m_physScale || 30;
  const dx = (cp.x - start.x) / scale;
  const dy = (cp.y - start.y) / scale;
  if (!dx && !dy) return;
  const to = { x: 0, y: 0 };
  for (let b = session.m_world.m_bodyList; b; b = b.m_next) {
    if (!b.__hwmpLocal || b.__hwmpPuppet) continue;
    const p = b.m_xf.position;
    to.x = p.x + dx; to.y = p.y + dy;
    b.SetXForm(to, b.m_sweep.a);
    b.m_linearVelocity.Set(0, 0);
    b.m_angularVelocity = 0;
  }
}

/** Every physics step in a race or solo run: checkpoints, laps and the custom finish. */
function trackCourse(session) {
  const L = session.level;
  const tags = L && L.__hwmpTags;
  const course = bridge.course;
  if (!tags || !bridge.raceMode || course.done || bridge.frozen) return;
  if (!tags.checkpoints.length && !tags.finishes.length) return;
  const ch = session.character;
  if (!ch || ch.dead || !ch.cameraFocus) return;
  const c = ch.cameraFocus.GetWorldCenter();
  const scale = L.m_physScale || session.m_physScale || 30;
  const near = (p) => { const dx = c.x - p.x / scale; const dy = c.y - p.y / scale; return dx * dx + dy * dy < CHECKPOINT_RADIUS * CHECKPOINT_RADIUS; };
  const { laps, ordered } = courseOf(tags);
  const cps = tags.checkpoints;
  if (ordered) {
    if (course.nextCp < cps.length) {
      const cp = cps[course.nextCp];
      if (!near(cp)) return;
      course.nextCp++;
      bridge.checkpoint = cp;
      emit('checkpoint', courseInfo(tags));
      emit('progress', courseInfo(tags));
      return;
    }
    const line = laps ? tags.finishes.find(near) : null;
    if (!line) return;
    if (course.lap < laps) {
      course.lap++;
      course.nextCp = 0;
      bridge.checkpoint = line;
      emit('lap', courseInfo(tags));
    } else {
      course.done = true;
      emit('courseFinish', courseInfo(tags));
    }
    emit('progress', courseInfo(tags));
    return;
  }
  for (const cp of cps) {
    if (cp === bridge.checkpoint || !near(cp)) continue;
    const first = !course.reached.has(cp);
    course.reached.add(cp);
    bridge.checkpoint = cp;
    if (first) { emit('checkpoint', courseInfo(tags)); emit('progress', courseInfo(tags)); }
    return;
  }
}

/** Survival: tell the race once when our character dies. */
function trackDeath(session) {
  const ch = session.character;
  if (bridge.deadReported || !bridge.raceMode || !ch || !ch.dead) return;
  bridge.deadReported = true;
  emit('died', session);
}

// ---- hits on racers ----------------------------------------------------------------------------
// With collisions on, a hard hit between the local player and a racer is reported (an AI racer
// then tumbles and gets back up). Impulses are summed per step; resting contact stays far below.
const HIT_IMPULSE = 18;
const stepHits = new Map(); // puppet -> { impulse, nx, ny } this step

const puppetOfShape = (sh) => sh && (sh.__hwmpPuppet || (sh.m_body && sh.m_body.__hwmpPuppet));
const isLocalShape = (sh) => !!sh && (sh.__hwmpLocal === true || !!(sh.m_body && sh.m_body.__hwmpLocal));

function installHitDetector(session) {
  const cl = session.contactListener;
  if (!cl || cl.__hwmpHits || typeof cl.Result !== 'function') return;
  cl.__hwmpHits = true;
  const orig = cl.Result;
  cl.Result = markWrapper(function (pt) {
    adopt(pt);
    try {
      if (bridge.collisions && pt && pt.normal) {
        const p1 = puppetOfShape(pt.shape1);
        const p2 = puppetOfShape(pt.shape2);
        const p = p1 || p2;
        if (p && !(p1 && p2) && isLocalShape(p1 ? pt.shape2 : pt.shape1)) {
          // The normal points from shape1 to shape2: flip it so it points into the racer.
          const sign = p2 ? 1 : -1;
          const imp = Math.max(0, pt.normalImpulse || 0);
          const acc = stepHits.get(p) || { impulse: 0, nx: 0, ny: 0 };
          acc.impulse += imp;
          acc.nx += pt.normal.x * sign * imp;
          acc.ny += pt.normal.y * sign * imp;
          stepHits.set(p, acc);
        }
      }
    } catch {}
    return orig.call(this, pt);
  }, orig);
}

function reportHits() {
  if (!stepHits.size) return;
  for (const [p, h] of stepHits) {
    if (h.impulse < HIT_IMPULSE) continue;
    let id = null;
    for (const [pid, q] of bridge.puppets) if (q === p) { id = pid; break; }
    if (!id) continue;
    const len = Math.hypot(h.nx, h.ny) || 1;
    emit('puppetHit', id, { impulse: h.impulse, nx: h.nx / len, ny: h.ny / len });
  }
  stepHits.clear();
}

/** Back to the main menu from anywhere in a level: playing, paused, character select or loading. */
function leaveSessionController(app) {
  const ctl = app.sessionController;
  if (!ctl) return;
  if (ctl.session) { ctl.returnToMainMenu(); return; }
  // No session yet (character menu or level still loading): abandon the controller so a load that
  // finishes later can't start a session on it (see the beginSession wrapper).
  ctl.__hwmpAbandoned = true;
  try { if (ctl.characterMenu) ctl.closeCharacterMenu(); } catch {}
  try { ctl.loadContainer.hide(); } catch {}
  app.closeSessionController();
}

const levelLoadWrapped = new WeakSet();
function wrapLevelLoadComplete(app) {
  if (levelLoadWrapped.has(app) || typeof app.levelLoadCompleteBind !== 'function') return;
  levelLoadWrapped.add(app);
  const orig = app.levelLoadCompleteBind;
  app.levelLoadCompleteBind = markWrapper(function (ev) {
    const r = orig.call(this, ev);
    // The loader reported an error: the game went back to the main menu.
    if (bridge.pendingLoad && app.mainMenu && !app.sessionController) {
      const p = bridge.pendingLoad;
      bridge.pendingLoad = null;
      p.reject(new Error('Level could not be loaded (not found or offline)'));
    }
    return r;
  }, orig);
}

function wrap(proto, name, make) {
  const orig = proto[name];
  if (typeof orig !== 'function' || orig.__hwmpWrapped) return;
  const w = markWrapper(make(orig), orig);
  w.__hwmpWrapped = true;
  proto[name] = w;
}

function installGameHooks() {
  const SessionP = Game.Session.prototype;
  const CtlP = Game.SessionController.prototype;

  wrap(SessionP, 'start', (orig) => function (...a) {
    const r = orig.apply(this, a);
    if (isRaceEligible(this)) onSessionStart(this);
    return r;
  });
  wrap(SessionP, 'getStartPoint', (orig) => function (...a) {
    const pt = orig.apply(this, a);
    // Not for AI racers' hidden replay sessions (their runs start where they were recorded).
    const replay = Game.ReplaySession && this instanceof Game.ReplaySession;
    if (!bridge.raceMode || replay || this.isReplay || this.isMenu || this.isEditorTest) return pt;
    try {
      const at = startPointFor(this);
      if (at && pt) { pt.x = at.x; pt.y = at.y; }
      // The first call creates the character; restarts reuse it and put it back here.
      if (pt && this._level && !this._level.__hwmpStart) this._level.__hwmpStart = { x: pt.x, y: pt.y };
    } catch (e) { log.warn('map tags', e); }
    return pt;
  });
  wrap(SessionP, 'die', (orig) => function (...a) {
    if (this === bridge.session) onSessionEnd(this);
    return orig.apply(this, a);
  });
  wrap(SessionP, 'levelComplete', (orig) => function (...a) {
    const r = orig.apply(this, a);
    if (this === bridge.session) {
      if (bridge.raceMode && courseOf(bridge.mapTags()).laps) { this.inputAllowed = true; return r; }
      emit('levelComplete', this);
      // The game locks the controls at the finish (its victory menu takes over). In a race that
      // menu is suppressed, so give the controls back: players keep driving while others finish.
      if (bridge.raceMode) this.inputAllowed = true;
    }
    return r;
  });
  for (const name of ['run30fps', 'run60fps']) {
    wrap(SessionP, name, (orig) => function (...a) {
      if (bridge.frozen && this === bridge.session) return undefined;
      return orig.apply(this, a);
    });
  }
  // Race mode: skip the character menu (character comes from our lobby, unless players pick) ...
  wrap(CtlP, 'begin', (orig) => function (...a) {
    const p = bridge.pendingLoad;
    if (p && !this.replayDataObject && this.levelDataObject && Number(this.levelDataObject.id) === p.levelId) {
      const S = Game.Settings;
      if (!this.levelDataObject.forceChar) {
        S.hideVehicle = false; S.characterIndex = p.characterIndex;
        // Players choose: the game's own character menu, which loads the level once they pick.
        if (p.pick) {
          p.picking = true;
          p.wait(PICK_TIMEOUT_MS);
          emit('picking');
          return orig.apply(this, a);
        }
      }
      this.incrementPlays = true;
      return this.loadSession();
    }
    return orig.apply(this, a);
  });
  // ... and don't pop the end-of-level menu while racing (players keep watching the race).
  wrap(CtlP, 'sessionCompleteHandler', (orig) => function (...a) {
    if (bridge.raceMode && this.session === bridge.session) {
      try { this.session.removeEventListener(a[0]?.type, this.sessionCompleteHandlerBind); } catch {}
      return undefined;
    }
    return orig.apply(this, a);
  });
  wrap(CtlP, 'beginSession', (orig) => function (...a) {
    if (this.__hwmpAbandoned) return undefined;
    return orig.apply(this, a);
  });
  wrap(CtlP, 'restartLevel', (orig) => function (...a) {
    if (bridge.raceMode && bridge.restartMode === 'off' && this.session) { emit('restartBlocked'); return undefined; }
    return orig.apply(this, a);
  });
  wrap(CtlP, 'returnToMainMenu', (orig) => function (...a) {
    const r = orig.apply(this, a);
    emit('exitedToMenu');
    return r;
  });

  onHook('preStep', (world) => {
    const s = bridge.session;
    if (!s || world !== s.m_world || !bridge.puppets.size) return;
    const now = bridge.now();
    for (const p of bridge.puppets.values()) {
      p.apply(now);
      if (p.freeAfterPose && p.snapshots.length) { p.freeAfterPose = false; p.setFree(true); }
    }
    if (bridge.collisions && !bridge.frozen) armCollisions(s);
  });
  onHook('postStep', (world) => {
    const s = bridge.session;
    if (!s || world !== s.m_world) return;
    reportHits();
    trackCourse(s);
    trackDeath(s);
    emit('step', s);
  });
  onHook('render', () => {
    const s = bridge.session;
    if (!s || !bridge.puppets.size) { emit('frame', s); return; }
    const now = bridge.now();
    for (const p of bridge.puppets.values()) { p.apply(now); p.paint(); }
    emit('frame', s);
  });
}

function localBounds(session, pad = 1.2) {
  const ch = session.character;
  if (!ch) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const b of bodiesOf(ch, bridge.layout)) {
    if (!b) continue;
    const p = b.m_xf.position;
    if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x; if (p.y < y0) y0 = p.y; if (p.y > y1) y1 = p.y;
  }
  return x0 === Infinity ? null : { x0: x0 - pad, y0: y0 - pad, x1: x1 + pad, y1: y1 + pad };
}

function armCollisions(session) {
  const mine = localBounds(session);
  if (!mine) return;
  for (const p of bridge.puppets.values()) {
    if (p.ghost) continue;
    const was = p.armed;
    p.updateArming(mine, ARM_AFTER_STEPS);
    if (p.armed && !was) p.setAlpha(1);
  }
}

function onSessionStart(session) {
  bridge.session = session;
  bridge.sessionSerial++;
  const ch = session.character;
  bridge.layout = computeLayout(ch);
  markLocalShapes(session);
  installContactFilter(session);
  installHitDetector(session);
  bridge.deadReported = false;
  bridge.spectating = null;
  bridge.__secondFocus = undefined;
  if (bridge.raceMode) {
    const restart = bridge.runSessions++ > 0;
    if (bridge.checkpoint && bridge.restartMode === 'checkpoint') {
      try { moveToCheckpoint(session); } catch (e) { log.warn('checkpoint respawn', e); }
    } else if (restart) {
      // Back to the start line: the course starts over too.
      bridge.course = newCourse();
      bridge.checkpoint = null;
      emit('progress', courseInfo(bridge.mapTags()));
    }
  }
  if (!ch.__hwmpHooked) {
    ch.__hwmpHooked = true;
    hookCharacterEvents(ch, (path, method, args) => {
      // Breaks can create new body parts; the character object outlives restarts, so use the
      // current session rather than the one this hook was installed in.
      if (bridge.session) markLocalShapes(bridge.session);
      emit('localEvent', path, method, args);
    });
  }
  for (const id of bridge.puppetSpecs.keys()) bridge.spawnPuppet(id);
  const p = bridge.pendingLoad;
  const S = Game.Settings;
  if (p && S && Number(S.levelIndex) === p.levelId) { bridge.pendingLoad = null; p.resolve(session); }
  emit('sessionStart', session, bridge.sessionSerial);
}

function onSessionEnd(session) {
  for (const id of [...bridge.puppets.keys()]) bridge.removePuppet(id, false);
  bridge.session = null;
  emit('sessionEnd', session);
}

/** Resolves once the game's classes are available and hooks are installed. */
export function initBridge() {
  return new Promise((resolve) => {
    const tryInit = () => {
      if (bridge.ready) return resolve(bridge);
      if (Game.Settings && Game.Session && Game.SessionController && Game.ContentLoader && hookState) {
        installGameHooks();
        bridge.ready = true;
        // A session may already be running if we initialized late.
        const s = Game.session;
        if (s && isRaceEligible(s)) onSessionStart(s);
        return resolve(bridge);
      }
      setTimeout(tryInit, 100);
    };
    tryInit();
  });
}

export { bodiesOf };
