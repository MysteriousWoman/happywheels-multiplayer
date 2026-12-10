// The game's small character head pictures (the ones its character menu uses), as image URLs.
// They come from the game's own sprite sheet, image/character_images, cut out once.

import { log } from '../log.js';

const icons = new Map(); // character index -> data URL
let state = 'idle';      // idle | loading | done
let retryAt = 0;

/** Where the game loaded its character pictures from (its asset folder name changes per build). */
function sheetUrl() {
  const loaded = performance.getEntriesByType('resource').map((e) => e.name);
  const sheet = loaded.find((n) => /\/character_images\.json(\?|$)/.test(n));
  if (sheet) return sheet;
  const asset = loaded.find((n) => /\/assets-[^/]+\//.test(n));
  return asset ? asset.replace(/(\/assets-[^/]+\/).*$/, '$1image/character_images/character_images.json') : null;
}

async function load() {
  const url = sheetUrl();
  if (!url) throw new Error('character pictures not loaded yet');
  const sheet = await (await fetch(url)).json();
  const img = new Image();
  img.src = new URL(sheet.meta.image, url).href;
  await img.decode();
  const frames = Array.isArray(sheet.frames) ? sheet.frames.map((f) => [f.filename, f]) : Object.entries(sheet.frames);
  for (const [name, f] of frames) {
    const m = /^char(\d+)\.png$/.exec(name);
    if (!m) continue;
    const { x, y, w, h } = f.frame;
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    c.getContext('2d').drawImage(img, x, y, w, h, 0, 0, w, h);
    icons.set(Number(m[1]), c.toDataURL());
  }
}

/** The head picture of character `index` (1-11), or null while it loads or if there is none. */
export function characterIcon(index) {
  if (icons.has(index)) return icons.get(index);
  if (state === 'idle' && performance.now() >= retryAt) {
    state = 'loading';
    load().then(() => { state = 'done'; }, (e) => {
      state = 'idle';
      retryAt = performance.now() + 10000;
      log.warn('character pictures:', e && e.message);
    });
  }
  return null;
}
