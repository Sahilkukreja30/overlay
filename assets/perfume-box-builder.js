import { CartAddEvent } from '@theme/events';

// Strings come from the theme locale (window.OverlayI18n, see layout/theme.liquid); English is the fallback.
const i18n = (key, fallback, vars = {}) => {
  const str = (window.OverlayI18n && window.OverlayI18n.builder && window.OverlayI18n.builder[key]) || fallback;
  return str.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, name) => (vars[name] == null ? '' : vars[name]));
};

/**
 * <perfume-box-builder>
 * Select up to N perfumes (repeats allowed). Each pick animates a bottle flying
 * from its card into the next free slot of the box. Adds ONE box variant to the
 * cart with the chosen perfumes stored as line item properties.
 */
/**
 * Pure pixel work for removing the plain white backdrop from a product photo. Self-contained on
 * purpose: its source is also injected into a Web Worker, so it must not reference anything outside.
 * Flood fill runs from the image edges and never inside the bottle's row-by-row outline, so white
 * highlights *inside* the bottle are untouched.
 */
function cutPixels(px, w, h) {
  const isBg = (i) => {
    const r = px[i], g = px[i + 1], b = px[i + 2];
    return r > 244 && g > 244 && b > 244 && Math.max(r, g, b) - Math.min(r, g, b) < 10;
  };
  const solid = (i) => px[i] < 232 || px[i + 1] < 232 || px[i + 2] < 232;
  const minX = new Int32Array(h).fill(w);
  const maxX = new Int32Array(h).fill(-1);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (solid((y * w + x) * 4)) {
        if (x < minX[y]) minX[y] = x;
        maxX[y] = x;
      }
    }
  }
  const seen = new Uint8Array(w * h);
  const stack = [];
  const push = (x, y) => {
    const k = y * w + x;
    if (seen[k] || !isBg(k * 4)) return;
    if (x >= minX[y] && x <= maxX[y]) return; // protected
    seen[k] = 1;
    stack.push(k);
  };
  for (let x = 0; x < w; x++) { push(x, 0); push(x, h - 1); }
  for (let y = 0; y < h; y++) { push(0, y); push(w - 1, y); }
  while (stack.length) {
    const k = stack.pop();
    const x = k % w;
    const y = (k - x) / w;
    if (x > 0) push(x - 1, y);
    if (x < w - 1) push(x + 1, y);
    if (y > 0) push(x, y - 1);
    if (y < h - 1) push(x, y + 1);
  }
  for (let k = 0; k < seen.length; k++) if (seen[k]) px[k * 4 + 3] = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const k = y * w + x;
      if (seen[k]) continue;
      if (seen[k - 1] || seen[k + 1] || seen[k - w] || seen[k + w]) px[k * 4 + 3] = 150;
    }
  }
}

const MAX_CUT = 800; // px: plenty for the on-screen bottle size, and cheap to process

/** Worker that does the cut-out off the main thread, so it can never make the animation stutter. */
let cutWorker;
const cutPending = new Map();
function getWorker() {
  if (cutWorker !== undefined) return cutWorker;
  try {
    const src = `const cutPixels=${cutPixels.toString()};
self.onmessage=async(e)=>{const {id,url,max}=e.data;try{
const res=await fetch(url,{mode:'cors'});const bmp=await createImageBitmap(await res.blob());
const k=Math.min(1,max/Math.max(bmp.width,bmp.height));const w=Math.round(bmp.width*k),h=Math.round(bmp.height*k);
const cv=new OffscreenCanvas(w,h);const ctx=cv.getContext('2d',{willReadFrequently:true});ctx.drawImage(bmp,0,0,w,h);
const d=ctx.getImageData(0,0,w,h);cutPixels(d.data,w,h);ctx.putImageData(d,0,0);
self.postMessage({id,blob:await cv.convertToBlob({type:'image/png'})});
}catch(err){self.postMessage({id,error:String(err)});}};`;
    cutWorker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    cutWorker.onmessage = (e) => {
      const done = cutPending.get(e.data.id);
      cutPending.delete(e.data.id);
      done?.(e.data);
    };
    cutWorker.onerror = () => {
      cutWorker = null;
      cutPending.forEach((done) => done({ error: 'worker failed' })); // fall back to the main thread
      cutPending.clear();
    };
  } catch (e) {
    cutWorker = null;
  }
  return cutWorker;
}

/** Same job on the main thread; only used if workers/OffscreenCanvas are unavailable. */
function cutoutMain(url) {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const k = Math.min(1, MAX_CUT / Math.max(img.naturalWidth, img.naturalHeight));
        const w = Math.round(img.naturalWidth * k);
        const h = Math.round(img.naturalHeight * k);
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, w, h);
        const data = ctx.getImageData(0, 0, w, h);
        cutPixels(data.data, w, h);
        ctx.putImageData(data, 0, 0);
        canvas.toBlob((blob) => resolve(blob ? URL.createObjectURL(blob) : url), 'image/png');
      } catch (e) {
        resolve(url);
      }
    };
    img.onerror = () => resolve(url);
    img.src = url;
  });
}

const cutoutCache = new Map();
const cutReady = new Map(); // url -> finished cut-out URL, readable synchronously so clicks never wait
let cutId = 0;
function cutout(url) {
  if (cutoutCache.has(url)) return cutoutCache.get(url);
  const job = new Promise((resolve) => {
    const worker = getWorker();
    if (!worker) return cutoutMain(url).then(resolve);
    const id = ++cutId;
    cutPending.set(id, (res) => {
      if (res.blob) resolve(URL.createObjectURL(res.blob));
      else cutoutMain(url).then(resolve); // worker couldn't fetch/process -> try the main thread
    });
    worker.postMessage({ id, url, max: MAX_CUT });
  });
  const tracked = job.then((r) => { cutReady.set(url, r); return r; });
  cutoutCache.set(url, tracked);
  return tracked;
}

const SCALE = 1.5; // bottle image height as a multiple of slot height
const DROP = 0.26; // how far the image bottom sits below the slot bottom (fraction of slot height) - base hides behind the front band
const BAND = 0.644; // where the front band starts, as a fraction of the box image height (matches the CSS clip-path)

/** cubic-bezier easing evaluator (same curves as CSS), used to sample one continuous path. */
function bezier(x1, y1, x2, y2) {
  return (x) => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    let lo = 0, hi = 1, t = x;
    for (let k = 0; k < 24; k++) {
      const cx = 3 * (1 - t) * (1 - t) * t * x1 + 3 * (1 - t) * t * t * x2 + t * t * t;
      if (Math.abs(cx - x) < 1e-4) break;
      if (cx < x) lo = t; else hi = t;
      t = (lo + hi) / 2;
    }
    return 3 * (1 - t) * (1 - t) * t * y1 + 3 * (1 - t) * t * t * y2 + t * t * t;
  };
}

class PerfumeBoxBuilder extends HTMLElement {
  /** @type {{id:string,title:string,image:string}[]} slot contents in fill order */
  picks = [];
  /** what each slot is currently showing / flying, so we only touch what changed */
  slotItem = [];
  flying = [];

  connectedCallback() {
    this.max = parseInt(this.dataset.slots, 10) || 4;
    this.querySelector('[data-box]').style.setProperty('--pbb-bottle-scale', SCALE);
    this.querySelector('[data-box]').style.setProperty('--pbb-bottle-drop', DROP);
    this.slotEls = [...this.querySelectorAll('[data-slot]')];
    this.cards = [...this.querySelectorAll('[data-perfume]')];
    this.atc = this.querySelector('[data-atc]');
    this.summary = this.querySelector('[data-summary]');
    this.track = this.querySelector('[data-track]');
    const step = () => this.track.clientWidth * 0.8;
    this.querySelector('[data-prev]').addEventListener('click', () => this.track.scrollBy({ left: -step(), behavior: 'smooth' }));
    this.querySelector('[data-next]').addEventListener('click', () => this.track.scrollBy({ left: step(), behavior: 'smooth' }));
    this.msg = this.querySelector('[data-message]');
    this.reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;

    this.cards.forEach((card) => {
      card.querySelector('[data-plus]').addEventListener('click', () => this.add(card));
      card.querySelector('[data-card-img]')?.addEventListener('click', () => !card.classList.contains('is-soldout') && this.add(card));
      card.querySelector('[data-minus]').addEventListener('click', () => this.removeLast(card.dataset.id));
    });
    this.slotEls.forEach((slot, i) =>
      slot.addEventListener('click', () => this.picks[i] && this.removeAt(i))
    );
    this.querySelector('[data-clear]').addEventListener('click', () => this.clear());
    this.atc.addEventListener('click', () => this.submit());
    const giftToggle = this.querySelector('[data-gift-toggle]');
    giftToggle?.addEventListener('change', () => {
      this.querySelector('[data-gift-fields]').hidden = !giftToggle.checked;
    });
    this.render();
    this.warmUp();
  }

  /** Prepare every bottle's cut-out while the browser is idle so clicking never blocks on it. */
  warmUp() {
    const queue = this.cards.map((c) => c.dataset.image).filter(Boolean);
    const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 200));
    const next = () => {
      const url = queue.shift();
      if (!url) return;
      cutout(url).then((r) => {
        const im = new Image();
        im.src = r;
        im.decode?.().catch(() => {});
        (this._pre = this._pre || []).push(im); // keep decoded bitmaps alive
        idle(next);
      });
    };
    idle(next);
  }

  /** Index of first empty slot */
  firstFree() {
    for (let i = 0; i < this.max; i++) if (!this.picks[i]) return i;
    return -1;
  }

  add(card) {
    const i = this.firstFree();
    if (i === -1) return this.say(`Your box is full (${this.max} max). Remove one to swap.`, true);
    const item = { id: card.dataset.id, title: card.dataset.title, image: card.dataset.image, pending: true };
    this.picks[i] = item;
    this.say('');
    const fromRect = PerfumeBoxBuilder.sq(card.querySelector('[data-card-img]').getBoundingClientRect());
    this.render({ skipSlot: i });
    const go = (src) => {
      if (this.picks[i] !== item) return; // removed while preparing
      item.cut = src;
      item.pending = false;
      this.flyIn(i, item, fromRect, src);
    };
    const cached = cutReady.get(item.image);
    if (cached) go(cached);
    else Promise.race([cutout(item.image), new Promise((r) => setTimeout(() => r(item.image), 1500))]).then(go);
  }

  removeLast(id) {
    for (let i = this.max - 1; i >= 0; i--) if (this.picks[i]?.id === id) return this.removeAt(i);
  }

  removeAt(i) {
    const item = this.picks[i];
    if (!item) return;
    this.picks[i] = undefined;
    this.say('');
    // Removed mid-flight: just cancel it.
    if (this.flying[i]) {
      this.flying[i].cancel();
      this.flying[i] = null;
      this.render();
      return;
    }
    const card = this.cards.find((c) => c.dataset.id === item.id);
    const bottleEl = this.slotEls[i].querySelector('img');
    if (!item.cut || !bottleEl || !card) return this.render();
    this.render({ keepSlot: i });
    this.flyOut(i, item, bottleEl, card);
  }

  clear() {
    this.picks.forEach((_, i) => this.picks[i] && this.removeAt(i));
  }

  /** Square rect centred on `r` (product images are square; avoids distortion in flight). */
  static sq(r) {
    const s = Math.min(r.width, r.height);
    return { left: r.left + (r.width - s) / 2, top: r.top + (r.height - s) / 2, width: s, height: s };
  }

  /** Where a bottle image ends up inside a slot (matches the CSS scale/drop). */
  slotTarget(slot) {
    const r = slot.getBoundingClientRect();
    const size = r.height * SCALE;
    return { left: r.left + (r.width - size) / 2, top: r.bottom + r.height * DROP - size, width: size, height: size };
  }

  /** A free-flying copy of the bottle, living in the box layer (above the slot bottles, below the band). */
  makeFlyer(src, size, cx, cy) {
    const box = this.querySelector('[data-box]');
    const br = box.getBoundingClientRect();
    const img = document.createElement('img');
    img.src = src;
    img.className = 'pbb-flyer';
    img.decoding = 'async';
    Object.assign(img.style, { left: `${cx - br.left - size / 2}px`, top: `${cy - br.top - size / 2}px`, width: `${size}px`, height: `${size}px` });
    box.append(img);
    return img;
  }

  /**
   * Builds ONE continuous path (dense keyframes, linear between them, so there are no stops or speed
   * changes at joints) for a bottle travelling between two square rects.
   *   - x and y follow different easings, which curves the path into a natural arc
   *   - going IN the y curve overshoots (swings up past the compartment, then settles down into it)
   *   - going OUT it dips up first (rises out of the box) before swooping to the card
   * Two bottles (a free-flying one in front of the box, and the real one behind the front band) get
   * the SAME frames and only swap opacity at the moment the bottle's base clears the band, so the
   * hand-off is invisible and nothing but transform + opacity is animated.
   */
  buildFlight(a, b, S, mode, bandY) {
    const N = 56;
    const ac = { x: a.left + a.width / 2, y: a.top + a.height / 2 };
    const bc = { x: b.left + b.width / 2, y: b.top + b.height / 2 };
    const dx = bc.x - ac.x;
    const dy = bc.y - ac.y;
    const s0 = a.width / S;
    const fs = b.width / S;
    // Every axis runs on the same smooth ease-in-out clock (speed is ZERO at both ends: it lifts off
    // gently and lands softly). The arc comes only from the y shape: going in it swings up past the
    // compartment and settles back down into it; going out it first dips up out of the box.
    const clock = (u) => 0.5 - 0.5 * Math.cos(Math.PI * u);
    const yShape = mode === 'in' ? bezier(0.3, 0, 0.55, 1.55) : bezier(0.3, -0.6, 0.5, 1);
    const ex = clock;
    const ey = (u) => yShape(clock(u));
    const es = clock;
    const tilt = mode === 'in' ? -4 : 4;
    const pts = [];
    let handoff = -1;
    for (let i = 0; i <= N; i++) {
      const u = i / N;
      const x = dx * ex(u);
      const y = dy * ey(u);
      const s = s0 + (fs - s0) * es(u);
      const r = tilt * Math.sin(Math.PI * u) * (1 - u);
      pts.push({ u, x, y, s, r });
      // base of the bottle (≈ 87% down its image) in viewport coords
      const baseY = ac.y + y + 0.37 * S * s;
      if (handoff < 0 && baseY < bandY - 6) handoff = i;
    }
    if (handoff < 0) handoff = mode === 'in' ? N : 0; // never clears the band: swap at the end / not at all
    // offsets relative to where the element physically sits (final spot when going in, start when going out)
    const ox = mode === 'in' ? -dx : 0;
    const oy = mode === 'in' ? -dy : 0;
    return { N, pts, handoff, ox, oy };
  }

  frames(path, who, pre = '') {
    // who: 'front' (free-flying, shown BEFORE the hand-off in 'in' mode / AFTER in 'out' mode) or 'back'
    const { N, pts, handoff, ox, oy } = path;
    const out = [];
    pts.forEach((p, i) => {
      const o = who === 'in-front' ? (i < handoff ? 1 : 0)
        : who === 'in-back' ? (i < handoff ? 0 : 1)
        : who === 'out-back' ? (i < handoff ? 1 : 0)
        : (i < handoff ? 0 : 1); // out-front
      const transform = `${pre}translate3d(${(ox + p.x).toFixed(2)}px,${(oy + p.y).toFixed(2)}px,0) scale(${p.s.toFixed(4)}) rotate(${p.r.toFixed(2)}deg)`;
      // sharp step at the hand-off: duplicate the previous frame just before it
      if (i === handoff && i > 0) {
        const prev = out[out.length - 1];
        out.push({ ...prev, offset: Math.max(0, p.u - 0.0004) });
      }
      out.push({ transform, opacity: o, offset: p.u, easing: 'linear' });
    });
    return out;
  }

  /** card -> into the box. See buildFlight(). */
  flyIn(i, item, a, src) {
    const target = this.slotTarget(this.slotEls[i]);
    const slot = this.slotEls[i];
    const holder = slot.querySelector('[data-slot-bottle]');
    holder.innerHTML = '';
    const bottle = document.createElement('img');
    bottle.src = src;
    bottle.alt = item.title;
    holder.append(bottle);
    this.slotItem[i] = item;
    slot.classList.add('is-filled');
    slot.setAttribute('aria-label', i18n('slot_filled', 'Slot {{ index }}: {{ title }}. Click to remove', { index: i + 1, title: item.title }));
    const pulse = () => {
      slot.classList.remove('is-pulse');
      void slot.offsetWidth;
      slot.classList.add('is-pulse');
    };
    if (this.reduce) return pulse();

    const box = this.querySelector('[data-box]');
    const br = box.getBoundingClientRect();
    const S = target.width; // the real bottle's own size
    const path = this.buildFlight(a, target, S, 'in', br.top + br.height * BAND);
    const flyer = this.makeFlyer(src, S, target.left + target.width / 2, target.top + target.height / 2);
    const D = 1050;
    const flyAnim = flyer.animate(this.frames(path, 'in-front'), { duration: D, fill: 'forwards' });
    const botAnim = bottle.animate(this.frames(path, 'in-back', 'translateX(-50%) '), { duration: D, fill: 'both' });
    this.flying[i] = {
      cancel: () => {
        flyAnim.cancel();
        botAnim.cancel();
        flyer.remove();
        this.slotItem[i] = null; // force fillSlot to clear the slot
        this.fillSlot(i, false);
      },
    };
    flyAnim.onfinish = () => flyer.remove();
    botAnim.onfinish = () => {
      botAnim.cancel(); // rests in its normal CSS position
      this.flying[i] = null;
      pulse();
    };
  }

  /** box -> back to its card. */
  flyOut(i, item, bottleEl, card) {
    const rect = bottleEl.getBoundingClientRect();
    const to = PerfumeBoxBuilder.sq(card.querySelector('[data-card-img]').getBoundingClientRect());
    const finish = () => !this.picks[i] && this.fillSlot(i, false);
    if (this.reduce) return finish();
    const box = this.querySelector('[data-box]');
    const br = box.getBoundingClientRect();
    const S = rect.width;
    const path = this.buildFlight(rect, to, S, 'out', br.top + br.height * BAND);
    const flyer = this.makeFlyer(item.cut || item.image, S, rect.left + rect.width / 2, rect.top + rect.height / 2);
    const D = 950;
    const flyAnim = flyer.animate(this.frames(path, 'out-front'), { duration: D, fill: 'forwards' });
    const botAnim = bottleEl.animate(this.frames(path, 'out-back', 'translateX(-50%) '), { duration: D, fill: 'both' });
    flyAnim.onfinish = () => flyer.remove();
    botAnim.onfinish = () => finish();
  }

  fillSlot(i, pulse) {
    const slot = this.slotEls[i];
    const item = this.picks[i];
    if (item?.pending) return; // still being prepared for its flight
    if (this.slotItem[i] === item) return; // unchanged: don't rebuild (and re-decode) the bottle
    const holder = slot.querySelector('[data-slot-bottle]');
    holder.innerHTML = '';
    this.slotItem[i] = item;
    if (item) {
      const img = document.createElement('img');
      img.src = item.cut || item.image;
      img.alt = item.title;
      holder.append(img);
    }
    slot.classList.toggle('is-filled', !!item);
    slot.setAttribute('aria-label', item ? i18n('slot_filled', 'Slot {{ index }}: {{ title }}. Click to remove', { index: i + 1, title: item.title }) : i18n('slot_empty', 'Empty slot {{ index }}', { index: i + 1 }));
    if (pulse) {
      slot.classList.remove('is-pulse');
      void slot.offsetWidth;
      slot.classList.add('is-pulse');
    }
  }

  render({ skipSlot, keepSlot } = {}) {
    this.slotEls.forEach((_, i) => i !== skipSlot && i !== keepSlot && this.fillSlot(i, false));
    const total = this.picks.filter(Boolean).length;
    const full = total >= this.max;
    this.querySelector('[data-count]').textContent = total;
    this.querySelector('[data-clear]').hidden = total === 0;
    this.pips = this.pips || [...this.querySelectorAll('[data-pip]')];
    this.pips.forEach((pip, i) => pip.classList.toggle('is-on', !!this.picks[i]));
    const known = this._known || (this._known = new Set());
    this.summary.innerHTML = '';
    for (let i = 0; i < this.max; i++) {
      const p = this.picks[i];
      const li = document.createElement('li');
      li.className = p ? '' : 'is-empty';
      const key = p ? `${i}:${p.id}` : null;
      if (p && !known.has(key)) li.classList.add('is-new');
      li.innerHTML = '<span class="pbb__summary-idx"></span><span class="pbb__summary-thumb"></span><span class="pbb__summary-name"></span>';
      li.querySelector('.pbb__summary-idx').textContent = i + 1;
      if (p) {
        const img = document.createElement('img');
        img.alt = '';
        img.src = p.cut || p.image;
        li.querySelector('.pbb__summary-thumb').append(img);
        li.querySelector('.pbb__summary-name').textContent = p.title;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.setAttribute('aria-label', i18n('remove', 'Remove {{ title }}', { title: p.title }));
        btn.textContent = '×';
        btn.addEventListener('click', () => this.removeAt(i));
        li.append(btn);
      } else {
        li.querySelector('.pbb__summary-name').textContent = i18n('slot_summary_empty', 'Empty');
      }
      this.summary.append(li);
    }
    this._known = new Set(this.picks.map((p, i) => (p ? `${i}:${p.id}` : null)).filter(Boolean));
    this.atc.disabled = total === 0;
    this.atc.querySelector('[data-atc-label]').textContent =
      total === 0 ? `Choose up to ${this.max} fragrances` : `${this.atc.dataset.label} · ${this.atc.dataset.price}`;
    this.cards.forEach((card) => {
      const n = this.picks.filter((p) => p?.id === card.dataset.id).length;
      card.querySelector('[data-qty]').textContent = n;
      card.classList.toggle('is-selected', n > 0);
      card.querySelector('[data-minus]').disabled = n === 0;
      card.querySelector('[data-plus]').disabled = full || card.classList.contains('is-soldout');
    });
  }

  say(text, error = false) {
    this.msg.textContent = text;
    this.msg.classList.toggle('is-error', error);
  }

  async submit() {
    const items = this.picks.filter(Boolean);
    if (!items.length) return;
    if (items.length < this.max && !confirm(`Your box has ${items.length} of ${this.max} perfumes. Add it anyway?`)) return;

    const properties = {};
    items.forEach((p, i) => (properties[`Perfume ${i + 1}`] = p.title));
    properties['_perfume_ids'] = items.map((p) => p.id).join(',');
    if (this.querySelector('[data-gift-toggle]')?.checked) {
      properties['Gift'] = 'Yes';
      const to = this.querySelector('[data-gift-to]').value.trim();
      const note = this.querySelector('[data-gift-message]').value.trim();
      if (to) properties['Gift recipient'] = to;
      if (note) properties['Gift message'] = note;
    }
    const instructions = this.querySelector('[data-instructions]')?.value.trim();
    if (instructions) properties['Instructions'] = instructions;

    const giftToggleEl = this.querySelector('[data-gift-toggle]');
    this.atc.disabled = true;
    this.say('Adding…');
    try {
      const res = await fetch(Theme.routes.cart_add_url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          items: [{ id: Number(this.dataset.variantId), quantity: 1, properties }],
          sections: 'cart-drawer',
          sections_url: window.location.pathname,
        }),
      });
      const data = await res.json();
      if (data.status) throw new Error(data.description || data.message);
      this.say('Added to cart ✓');
      this.dispatchEvent(
        new CartAddEvent({}, this.id || 'perfume-box', {
          source: 'perfume-box-builder',
          itemCount: 1,
          variantId: this.dataset.variantId,
          sections: data.sections,
        })
      );
      this.picks = [];
      this.querySelectorAll('[data-gift-to], [data-gift-message], [data-instructions]').forEach((el) => (el.value = ''));
      if (giftToggleEl) giftToggleEl.checked = false;
      this.querySelector('[data-gift-fields]')?.setAttribute('hidden', '');
      this.render();
    } catch (e) {
      this.say(e.message || i18n('add_error', 'Could not add to cart'), true);
      this.atc.disabled = false;
    }
  }
}

if (!customElements.get('perfume-box-builder')) customElements.define('perfume-box-builder', PerfumeBoxBuilder);
