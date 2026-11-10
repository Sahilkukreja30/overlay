import { CartAddEvent } from '@theme/events';

/**
 * <perfume-box-builder>
 * Select up to N perfumes (repeats allowed). Each pick animates a bottle flying
 * from its card into the next free slot of the box. Adds ONE box variant to the
 * cart with the chosen perfumes stored as line item properties.
 */
/**
 * Remove the plain white backdrop from a product photo (flood fill from the edges, so white
 * highlights *inside* the bottle are untouched). Returns an object URL of a transparent PNG,
 * or the original URL if the image can't be processed.
 */
const cutoutCache = new Map();
const cutReady = new Map(); // url -> finished cut-out URL, readable synchronously so clicks never wait
function cutout(url) {
  if (cutoutCache.has(url)) return cutoutCache.get(url);
  const job = new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const k0 = Math.min(1, 800 / Math.max(img.naturalWidth, img.naturalHeight));
        const w = Math.round(img.naturalWidth * k0);
        const h = Math.round(img.naturalHeight * k0);
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, w, h);
        const data = ctx.getImageData(0, 0, w, h);
        const px = data.data;
        const isBg = (i) => {
          const r = px[i], g = px[i + 1], b = px[i + 2];
          return r > 244 && g > 244 && b > 244 && Math.max(r, g, b) - Math.min(r, g, b) < 10;
        };
        // 1) Bottle outline: for every row, the span between the first and last "solid" pixel.
        //    Anything inside that span is protected, so bright silver highlights can never be cut.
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
        // 2) Flood fill the white backdrop from the edges, but never inside the outline.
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
        for (let k = 0; k < seen.length; k++) {
          if (seen[k]) px[k * 4 + 3] = 0;
        }
        // soften the cut edge by one pixel so it doesn't look jagged
        for (let y = 1; y < h - 1; y++) {
          for (let x = 1; x < w - 1; x++) {
            const k = y * w + x;
            if (seen[k]) continue;
            if (seen[k - 1] || seen[k + 1] || seen[k - w] || seen[k + w]) px[k * 4 + 3] = 150;
          }
        }
        ctx.putImageData(data, 0, 0);
        canvas.toBlob((blob) => resolve(blob ? URL.createObjectURL(blob) : url), 'image/png');
      } catch (e) {
        resolve(url); // tainted canvas etc. -> fall back to the original photo
      }
    };
    img.onerror = () => resolve(url);
    img.src = url;
  });
  const tracked = job.then((r) => { cutReady.set(url, r); return r; });
  cutoutCache.set(url, tracked);
  return tracked;
}

const SCALE = 1.5; // bottle image height as a multiple of slot height
const DROP = 0.26; // how far the image bottom sits below the slot bottom (fraction of slot height) - base hides behind the front band
const HOVER_MAX = 120; // px the bottle hovers above the box before lowering in

class PerfumeBoxBuilder extends HTMLElement {
  /** @type {{id:string,title:string,image:string}[]} slot contents in fill order */
  picks = [];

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
    const item = { id: card.dataset.id, title: card.dataset.title, image: card.dataset.image };
    this.picks[i] = item;
    this.say('');
    const from = card.querySelector('[data-card-img]');
    const fromRect = PerfumeBoxBuilder.sq(from.getBoundingClientRect());
    this.render({ skipSlot: i });
    // Use the ready-made cut-out instantly when we have it; otherwise prepare it (rare, first second only).
    const go = (src) => {
      if (this.picks[i] !== item) return;
      item.cut = src;
      const target = this.slotTarget(this.slotEls[i]);
      const hover = this.reduce ? 0 : Math.min(target.height * 0.22, HOVER_MAX);
      this.travel(fromRect, target, src, { mode: 'in', hover }).then((flyer) => {
        if (this.picks[i] !== item) return flyer.remove();
        this.fillSlot(i, true); // identical bottle, already in place under the flyer
        requestAnimationFrame(() => requestAnimationFrame(() => flyer.remove()));
      });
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
    const card = this.cards.find((c) => c.dataset.id === item.id);
    const bottleEl = this.slotEls[i].querySelector('img');
    const rect = bottleEl?.getBoundingClientRect();
    this.picks[i] = undefined;
    this.say('');
    this.render({ keepSlot: i });
    const clearSlot = () => !this.picks[i] && this.fillSlot(i, false);
    if (!bottleEl || !rect || !card) return clearSlot();
    const hover = this.reduce ? 0 : Math.min(rect.height * 0.22, HOVER_MAX);
    const to = PerfumeBoxBuilder.sq(card.querySelector('[data-card-img]').getBoundingClientRect());
    // One continuous motion: rise out of the box, then arc back to the card.
    const flight = this.travel(rect, to, item.cut || item.image, { mode: 'out', hover });
    clearSlot(); // same frame the free-flying copy appears, so there is no gap
    flight.then((f) => f.remove());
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

  /**
   * One continuous flight of a bottle between two square rects.
   *  mode 'in'  : card -> lift -> arc -> lowers INTO the box, ending exactly in its slot
   *  mode 'out' : slot -> rises out of the box -> arcs back to its card
   * The copy lives inside the box element, stacked above the slots but below the front band, so
   * the same animation that carries it across the page also tucks it behind the band at the end.
   * It is drawn once at its larger size and only ever scaled down (sharp, no re-rasterising).
   */
  travel(a, b, src, { mode, hover = 0 }) {
    return new Promise((resolve) => {
      const box = this.querySelector('[data-box]');
      const br = box.getBoundingClientRect();
      const img = document.createElement('img');
      img.src = src;
      img.className = 'pbb-flyer';
      img.decoding = 'async';
      img.style.opacity = '0';
      const S = Math.max(a.width, b.width);
      const anchor = mode === 'in' ? b : a; // where the element physically sits; transforms move it from there
      const cx = anchor.left + anchor.width / 2;
      const cy = anchor.top + anchor.height / 2;
      Object.assign(img.style, { left: `${cx - br.left - S / 2}px`, top: `${cy - br.top - S / 2}px`, width: `${S}px`, height: `${S}px` });
      box.append(img);

      const dx = b.left + b.width / 2 - (a.left + a.width / 2);
      const dy = b.top + b.height / 2 - (a.top + a.height / 2);
      const s0 = a.width / S;
      const fs = b.width / S;
      const t = (x, y, s, r = 0) => `translate3d(${x}px,${y}px,0) scale(${s}) rotate(${r}deg)`;
      const arc = -Math.min(110, Math.abs(dy) * 0.22 + 40);

      let frames;
      let duration;
      if (this.reduce) {
        duration = 450;
        frames = mode === 'in'
          ? [{ transform: t(-dx, -dy, s0) }, { transform: t(0, 0, fs) }]
          : [{ transform: t(0, 0, s0) }, { transform: t(dx, dy, fs) }];
      } else if (mode === 'in') {
        duration = 1000;
        // offsets are relative to the final resting place (0,0)
        frames = [
          { transform: t(-dx, -dy, s0), offset: 0, easing: 'cubic-bezier(.2,.8,.3,1)' },
          { transform: t(-dx + dx * 0.03, -dy - 26, s0 * 1.08, -2), offset: 0.14, easing: 'cubic-bezier(.4,0,.6,1)' },
          { transform: t(-dx * 0.45, (-dy - hover) * 0.55 + arc, ((s0 + fs) / 2) * 1.03, -3), offset: 0.4, easing: 'cubic-bezier(.3,0,.4,1)' },
          { transform: t(0, -hover, fs, 0), offset: 0.66, easing: 'cubic-bezier(.45,0,.55,1)' },
          { transform: t(0, 6, fs, 0), offset: 0.9, easing: 'ease-out' },
          { transform: t(0, 0, fs, 0), offset: 1 },
        ];
      } else {
        duration = 850;
        // offsets are relative to where the bottle starts (inside the box)
        frames = [
          { transform: t(0, 0, s0), offset: 0, easing: 'cubic-bezier(.3,.7,.3,1)' },
          { transform: t(0, -hover, s0), offset: 0.24, easing: 'cubic-bezier(.4,0,.3,1)' },
          { transform: t(dx * 0.5, -hover + (dy + hover) * 0.5 + arc, ((s0 + fs) / 2) * 1.02, 3), offset: 0.62, easing: 'cubic-bezier(.3,0,.2,1)' },
          { transform: t(dx, dy, fs, 0), offset: 1 },
        ];
      }

      const start = () => {
        img.style.opacity = '1';
        img.animate(frames, { duration, fill: 'forwards' }).onfinish = () => resolve(img);
      };
      if (!img.complete && img.decode) img.decode().then(start, start);
      else start();
    });
  }

  fillSlot(i, pulse) {
    const slot = this.slotEls[i];
    const item = this.picks[i];
    const holder = slot.querySelector('[data-slot-bottle]');
    holder.innerHTML = '';
    if (item) {
      const img = document.createElement('img');
      img.src = item.cut || item.image;
      img.alt = item.title;
      holder.append(img);
    }
    slot.classList.toggle('is-filled', !!item);
    slot.setAttribute('aria-label', item ? `Slot ${i + 1}: ${item.title}. Click to remove` : `Empty slot ${i + 1}`);
    if (pulse) {
      slot.classList.remove('is-pulse');
      void slot.offsetWidth;
      slot.classList.add('is-pulse');
    }
  }

  render({ skipSlot, keepSlot } = {}) {
    this.slotEls.forEach((_, i) => i !== skipSlot && i !== keepSlot && this.fillSlot(i, false));
    if (skipSlot !== undefined) {
      // keep target slot visually empty until the flyer lands
      const s = this.slotEls[skipSlot];
      s.querySelector('[data-slot-bottle]').innerHTML = '';
      s.classList.remove('is-filled');
    }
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
        btn.setAttribute('aria-label', `Remove ${p.title}`);
        btn.textContent = '×';
        btn.addEventListener('click', () => this.removeAt(i));
        li.append(btn);
      } else {
        li.querySelector('.pbb__summary-name').textContent = 'Empty';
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
      this.render();
    } catch (e) {
      this.say(e.message || 'Could not add to cart', true);
      this.atc.disabled = false;
    }
  }
}

if (!customElements.get('perfume-box-builder')) customElements.define('perfume-box-builder', PerfumeBoxBuilder);
