// Race progress bar: a line along the bottom of the screen, from the start to the finish flag,
// with every racer's picture at how far along they are. Pictures: their Steam profile picture,
// else their character's head, else a colored dot with their initial.
//
// Each player works the bar out from what their own game shows: the other racers' positions are
// already sent for drawing them, so the bar needs nothing new over the network.

import { h } from './dom.js';
import { characterIcon } from '../game/charIcons.js';
import { courseOf } from '../game/bridge.js';

const hue = (id) => { let x = 7; for (const ch of String(id)) x = (x * 31 + ch.charCodeAt(0)) >>> 0; return x % 360; };

/** How far along the start-to-finish line `pos` is, 0 to 1 (the best of several finish lines). */
export function trackFraction(track, pos) {
  let best = 0;
  for (const f of track.finishes) {
    const dx = f.x - track.start.x;
    const dy = f.y - track.start.y;
    const len = dx * dx + dy * dy;
    if (!len) continue;
    const t = ((pos.x - track.start.x) * dx + (pos.y - track.start.y) * dy) / len;
    best = Math.max(best, Math.min(1, Math.max(0, t)));
  }
  return best;
}

/** avatarUrl(id): a Steam profile picture's URL once loaded, else null. */
export function createProgressBar({ mp, bridge, avatarUrl }) {
  const markers = new Map(); // racer id -> { el, img, dot, src }
  const last = new Map();    // racer id -> last known fraction (a racer we can't see stays put)
  const lane = h('div', { class: 'pb-lane' });
  const el = h('div', { class: 'progressbar' }, h('div', { class: 'pb-line' }), h('div', { class: 'pb-start' }), h('div', { class: 'pb-flag' }), lane);
  let raceId = null;

  function characterOf(id) {
    if (id === mp.self.id) return bridge.localCharacterInfo().characterIndex;
    const spec = bridge.puppetSpecs.get(id);
    return (spec && spec.spec.characterIndex) || mp.players.get(id)?.character || 1;
  }

  function marker(id) {
    let m = markers.get(id);
    if (!m) {
      const img = h('img', { alt: '' });
      const dot = h('span', { class: 'pb-dot' });
      m = { el: h('div', { class: 'pb-racer' }, img, dot), img, dot, src: '' };
      markers.set(id, m);
      lane.append(m.el);
    }
    return m;
  }

  function paint(m, id, p) {
    const src = (!p.bot && avatarUrl(id)) || characterIcon(characterOf(id)) || '';
    if (src !== m.src) {
      m.src = src;
      if (src) m.img.src = src; else m.img.removeAttribute('src');
      m.img.style.display = src ? '' : 'none';
      m.dot.style.display = src ? 'none' : '';
    }
    if (!src) {
      const letter = (p.name || '?').trim().charAt(0).toUpperCase() || '?';
      if (m.dot.textContent !== letter) m.dot.textContent = letter;
      m.dot.style.background = `hsl(${hue(id)}, 65%, 48%)`;
    }
  }

  /** Updates the bar for `race`; false when there is nothing to measure against (no finish found). */
  function update(race) {
    if (race.id !== raceId) { raceId = race.id; last.clear(); }
    const tags = bridge.mapTags();
    const { laps } = courseOf(tags);
    // Laps go round in circles: there, count checkpoints passed instead of distance.
    const lapUnits = laps > 1 ? laps * ((tags ? tags.checkpoints.length : 0) + 1) : 0;
    const track = lapUnits ? null : bridge.track();
    if (!lapUnits && !track) return false;
    const seen = new Set();
    const placed = [];
    for (const id of race.participants) {
      const p = mp.players.get(id);
      if (!p) continue;
      let t = null;
      if (race.finishes[id] != null) t = 1;
      else if (lapUnits) t = Math.min(1, (race.progress[id] || 0) / lapUnits);
      else {
        const pos = bridge.racerPosition(id === mp.self.id ? null : id);
        if (pos) t = trackFraction(track, pos);
      }
      if (t == null) t = last.get(id);
      else last.set(id, t);
      if (t == null) continue;
      seen.add(id);
      const m = marker(id);
      paint(m, id, p);
      placed.push({ id, m, t });
    }
    // Racers side by side: every other one sits a little higher, so no picture hides another.
    placed.sort((a, b) => a.t - b.t);
    let prev = -1;
    let up = false;
    for (const { id, m, t } of placed) {
      up = prev >= 0 && t - prev < 0.05 ? !up : false;
      prev = t;
      const out = race.dnf.has(id) || race.deaths[id] != null;
      const cls = `pb-racer${id === mp.self.id ? ' me' : ''}${race.finishes[id] != null ? ' done' : ''}${out ? ' out' : ''}${up ? ' up' : ''}`;
      if (m.el.className !== cls) m.el.className = cls;
      const left = `${(t * 100).toFixed(2)}%`;
      if (m.el.style.left !== left) m.el.style.left = left;
      m.el.style.zIndex = id === mp.self.id ? '50' : String(1 + Math.round(t * 40));
    }
    for (const [id, m] of markers) if (!seen.has(id)) { m.el.remove(); markers.delete(id); }
    return true;
  }

  return { el, update };
}
