/* Quiet Desk core: tiny DOM helper, API, saving, dialogs, media. Everything hangs off window.Q. */
(function () {
  'use strict';
  const Q = (window.Q = { apps: [], user: null });

  /* ---- small utilities ---- */
  Q.$ = (s, r = document) => r.querySelector(s);
  Q.uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  Q.clamp = (n, a, b) => Math.min(b, Math.max(a, n));
  Q.debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
  Q.dayKey = (d = new Date()) => { d = new Date(d); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  Q.fmt = {
    date: t => new Date(t).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }),
    short: t => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }),
    time: t => new Date(t).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }),
    words: s => (String(s).trim().match(/\S+/g) || []).length,
  };

  const SVGNS = 'http://www.w3.org/2000/svg';
  Q.h = function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style' && typeof v === 'object') { for (const [sk, sv] of Object.entries(v)) { if (sk.startsWith('--')) el.style.setProperty(sk, sv); else el.style[sk] = sv; } }
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'value') el.value = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(kid));
    return el;
  };
  /* icon glyph: paths are our own static strings */
  Q.glyph = d => { const s = document.createElementNS(SVGNS, 'svg'); s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('class', 'glyph'); s.setAttribute('aria-hidden', 'true'); s.innerHTML = d; return s; };

  /* ---- events ---- */
  const bus = {};
  Q.on = (n, f) => (bus[n] = bus[n] || []).push(f);
  Q.emit = (n, d) => (bus[n] || []).forEach(f => f(d));

  /* ---- API ---- */
  Q.api = async function (method, url, body, opts = {}) {
    const r = await fetch(url, {
      method, credentials: 'same-origin', keepalive: !!opts.keepalive,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let j = {};
    try { j = await r.json(); } catch {}
    if (!r.ok) {
      if (r.status === 401 && Q.user && !url.endsWith('/login')) Q.emit('signedout');
      const e = new Error(j.error || 'Something went wrong.'); e.status = r.status; throw e;
    }
    return j;
  };

  /* ---- saving ---- */
  const saveEl = () => Q.$('#saveState');
  const S = (Q.store = { docs: {}, big: new Set(), cache: {}, dirty: new Set(), inflight: new Set(), timers: {}, failed: 0 });
  const setState = t => { const e = saveEl(); if (e) e.textContent = t; };

  S.boot = async function () {
    const r = await Q.api('GET', '/api/bootstrap');
    S.docs = r.docs || {}; S.big = new Set(r.big || []); S.cache = {}; S.dirty.clear();
    return r;
  };
  S.get = (id, def) => (id in S.docs ? S.docs[id] : def);
  S.ids = prefix => Object.keys(S.docs).filter(k => k.startsWith(prefix));
  S.set = (id, v) => { S.docs[id] = v; S.queue(id); };
  S.queue = (id, delay = 700) => {
    S.dirty.add(id); setState('Saving…');
    clearTimeout(S.timers[id]); S.timers[id] = setTimeout(() => S.push(id), delay);
  };
  S.value = id => (id.startsWith('big-') ? S.cache[id] : S.docs[id]);
  S.push = async function (id, keepalive = false) {
    if (S.inflight.has(id)) { S.timers[id] = setTimeout(() => S.push(id), 400); return; }
    if (!S.dirty.has(id)) return;
    S.dirty.delete(id); S.inflight.add(id);
    try {
      const v = S.value(id);
      if (v === undefined) await Q.api('DELETE', '/api/doc/' + id);
      else await Q.api('PUT', '/api/doc/' + id, { v }, { keepalive });
      S.failed = 0;
    } catch (e) {
      S.dirty.add(id); S.failed++;
      setState('Not saved');
      if (e.status === 413 || e.status === 409) { S.dirty.delete(id); Q.toast(e.message); }
      else S.timers[id] = setTimeout(() => S.push(id), Math.min(30000, 2000 * S.failed));
    } finally {
      S.inflight.delete(id);
      if (!S.dirty.size && !S.inflight.size && !S.failed) setState('Saved');
    }
  };
  S.del = id => { delete S.docs[id]; delete S.cache[id]; S.big.delete(id); S.queue(id, 50); };
  S.flush = () => { for (const id of [...S.dirty]) { clearTimeout(S.timers[id]); S.push(id, true); } };
  S.getBig = async function (id) {
    if (id in S.cache) return S.cache[id];
    if (!S.big.has(id)) return null;
    S.cache[id] = await Q.api('GET', '/api/doc/' + id);
    return S.cache[id];
  };
  S.setBig = (id, v) => { S.cache[id] = v; S.big.add(id); S.queue(id, 900); };
  S.bigIds = prefix => [...S.big].filter(k => k.startsWith(prefix));
  window.addEventListener('pagehide', () => S.flush());
  document.addEventListener('visibilitychange', () => { if (document.hidden) S.flush(); });
  window.addEventListener('online', () => S.flush());

  /* ---- toast and dialogs ---- */
  let toastT;
  Q.toast = function (msg) {
    const t = Q.$('#toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 2600);
  };
  Q.modal = function (build) {
    const m = Q.$('#modal'); m.replaceChildren(); m.hidden = false;
    const close = v => { m.hidden = true; m.replaceChildren(); m._done && m._done(v); m._done = null; };
    m.onpointerdown = e => { if (e.target === m) close(null); };
    m.append(build(close));
    return new Promise(res => { m._done = res; });
  };
  Q.confirm = (title, msg, ok = 'Delete', danger = true) => Q.modal(close => Q.h('div', { class: 'card', role: 'alertdialog' },
    Q.h('h2', {}, title), msg ? Q.h('p', {}, msg) : null,
    Q.h('div', { class: 'row' },
      Q.h('button', { class: 'btn', onclick: () => close(false) }, 'Cancel'),
      Q.h('button', { class: 'btn ' + (danger ? 'danger' : 'primary'), onclick: () => close(true) }, ok)))).then(v => !!v);
  Q.ask = (title, { label = '', value = '', ok = 'Save', multiline = false, type = 'text', hint = '' } = {}) => Q.modal(close => {
    const inp = multiline ? Q.h('textarea', { class: 'field', rows: 4 }) : Q.h('input', { class: 'field', type, autocomplete: 'off' });
    inp.value = value;
    const go = () => close(inp.value);
    if (!multiline) inp.addEventListener('keydown', e => { if (e.key === 'Enter') go(); });
    setTimeout(() => inp.focus(), 30);
    return Q.h('div', { class: 'card' }, Q.h('h2', {}, title), label ? Q.h('p', {}, label) : null, inp, hint ? Q.h('p', { style: { marginTop: '8px' } }, hint) : null,
      Q.h('div', { class: 'row' }, Q.h('button', { class: 'btn', onclick: () => close(null) }, 'Cancel'), Q.h('button', { class: 'btn primary', onclick: go }, ok)));
  });
  Q.info = (title, msg) => Q.modal(close => Q.h('div', { class: 'card' }, Q.h('h2', {}, title), Q.h('p', {}, msg), Q.h('div', { class: 'row' }, Q.h('button', { class: 'btn primary', onclick: () => close(true) }, 'OK'))));

  /* ---- images and audio the person attaches ---- */
  const readAs = (file, how) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r[how](file); });
  Q.imageToJpeg = async function (file, max = 900, quality = 0.8) {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
      const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement('canvas'); c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
      const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(img, 0, 0, c.width, c.height);
      return c.toDataURL('image/jpeg', quality).split(',')[1];
    } finally { URL.revokeObjectURL(url); }
  };
  const urls = {};
  Q.media = {
    MAX_AUDIO: 600 * 1024,
    /* adds a File and resolves to its doc id, or throws a friendly error */
    async add(file) {
      let rec;
      if (file.type.startsWith('image/')) rec = { t: 'image/jpeg', n: file.name, d: await Q.imageToJpeg(file) };
      else if (file.type.startsWith('audio/')) {
        if (file.size > Q.media.MAX_AUDIO) throw new Error('That audio file is over 600 KB. Try a shorter clip or a lower bitrate.');
        rec = { t: file.type, n: file.name, d: (await readAs(file, 'readAsDataURL')).split(',')[1] };
      } else throw new Error('Only images and audio can be attached.');
      const id = 'big-m-' + Q.uid();
      S.setBig(id, rec);
      return id;
    },
    async url(id) {
      if (urls[id]) return urls[id];
      const rec = await S.getBig(id); if (!rec) return null;
      const bin = atob(rec.d), arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      return (urls[id] = URL.createObjectURL(new Blob([arr], { type: rec.t })));
    },
    remove(id) { if (urls[id]) { URL.revokeObjectURL(urls[id]); delete urls[id]; } S.del(id); },
  };
  /* a hidden file picker that resolves with chosen files */
  Q.pickFiles = (accept, multiple = true) => new Promise(res => {
    const i = Q.h('input', { type: 'file', accept, multiple, style: { display: 'none' } });
    i.addEventListener('change', () => { res([...i.files]); i.remove(); });
    document.body.append(i); i.click();
  });

  /* ---- app registry ---- */
  Q.registerApp = a => Q.apps.push(a);
})();

;
/* The window: sky, sun, light on the wall, and floating dust, all driven by the real time of day. */
(function () {
  'use strict';
  const Q = window.Q;
  const root = document.documentElement;

  /* key moments of the day: hour, top of sky, bottom of sky, sun colour, silhouette, stars, wall tint, wall tint strength, patch opacity */
  const K = [
    [0,    '#070a1c', '#1b2447', '#9bb0ff', '#0a0b17', '#04040a', 1,   '80,100,200',  .22, 0],
    [4.5,  '#10163a', '#3a3a6e', '#c4a8ff', '#15152a', '#0a0a18', .8,  '90,100,200',  .2,  0],
    [6,    '#5e5b92', '#f19a78', '#ffb27a', '#3a2b3a', '#1f1722', .1,  '255,140,90',  .3,  .55],
    [8,    '#7fb2da', '#fbd7a0', '#fff0b8', '#4a5a66', '#2c3943', 0,   '255,220,160', .18, .7],
    [12,   '#5aa5e6', '#cfe8fa', '#ffffff', '#566b78', '#33424d', 0,   '255,246,220', .1,  .3],
    [15.5, '#6aa0d6', '#f3dcae', '#ffe4a0', '#52606b', '#303c46', 0,   '255,214,150', .18, .6],
    [17.5, '#a779a0', '#ff9c4f', '#ffbf63', '#42303a', '#241a22', 0,   '255,140,40',  .46, 1],
    [19,   '#3b3769', '#d6665e', '#ff8f5a', '#2a2030', '#150f1a', .35, '230,110,80',  .28, .4],
    [20.5, '#12183a', '#2a2f63', '#8d9cff', '#101225', '#06060f', .9,  '90,100,200',  .22, 0],
    [24,   '#070a1c', '#1b2447', '#9bb0ff', '#0a0b17', '#04040a', 1,   '80,100,200',  .22, 0],
  ];
  const hex = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
  const mix = (a, b, t) => a + (b - a) * t;
  const mixHex = (a, b, t) => '#' + hex(a).map((v, i) => Math.round(mix(v, hex(b)[i], t)).toString(16).padStart(2, '0')).join('');
  const mixRgb = (a, b, t) => a.split(',').map((v, i) => Math.round(mix(+v, +b.split(',')[i], t))).join(',');

  let forced = null; // tapping the window cycles a preview
  function hour() { if (forced !== null) return forced; const d = new Date(); return d.getHours() + d.getMinutes() / 60; }

  function apply() {
    const h = hour();
    let i = 0; while (i < K.length - 2 && h >= K[i + 1][0]) i++;
    const a = K[i], b = K[i + 1], t = Q.clamp((h - a[0]) / (b[0] - a[0] || 1), 0, 1);
    const set = (k, v) => root.style.setProperty(k, v);
    const night0 = mix(a[6], b[6], t);
    set('--sky-top', mixHex(a[1], b[1], t)); set('--sky-bot', mixHex(a[2], b[2], t));
    const sun = mixHex(a[3], b[3], t); set('--sun', sun); set('--sunrgb', hex(sun).join(','));
    set('--sil', mixHex(a[4], b[4], t)); set('--sil2', mixHex(a[5], b[5], t));
    set('--stars', mix(a[6], b[6], t).toFixed(2));
    set('--room-tint', mixRgb(a[7], b[7], t)); set('--room-tint-a', mix(a[8], b[8], t).toFixed(2));
    const pa = mix(a[9], b[9], t); set('--patch-a', Math.min(1, pa * 1.15).toFixed(2)); set('--ray-a', Math.min(1, Math.max(pa * 1.3, night0 * 0.32)).toFixed(2));
    const night = mix(a[6], b[6], t);
    set('--dim', (0.6 + night * 0.3).toFixed(2));
    set('--lamp', night > 0.4 ? '#ffd27a' : 'transparent');
    // low sun sits near the horizon, midday sun rides high
    const sunEl = Q.$('#window .sun'); if (sunEl) sunEl.style.bottom = (h > 5 && h < 20 ? mix(-34, 6, Math.sin(Math.PI * Q.clamp((h - 5.5) / 14, 0, 1))) : -60) + '%';
    const c = Q.$('#clockbit'); if (c && forced === null) c.textContent = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const g = Q.$('#greet'); if (g) g.textContent = greeting(h);
    window.dispatchEvent(new CustomEvent('desk-light', { detail: { night } }));
  }
  function greeting(h) {
    const n = Q.user ? Q.user.name : '';
    const who = n ? ', ' + n : '';
    if (h < 4.5) return 'still up' + who + '? stay gentle.';
    if (h < 11) return 'good morning' + who + '.';
    if (h < 17) return 'good afternoon' + who + '.';
    if (h < 21) return 'good evening' + who + '.';
    return 'quiet night' + who + '.';
  }

  /* drifting dust in the light */
  function motes() {
    const cv = Q.$('#window .motes'); if (!cv) return;
    const x = cv.getContext('2d'); let W = 0, H = 0, P = [];
    const size = () => { const r = cv.getBoundingClientRect(); W = cv.width = Math.max(1, r.width | 0); H = cv.height = Math.max(1, r.height | 0); P = Array.from({ length: 26 }, () => ({ x: Math.random() * W, y: Math.random() * H, r: 0.6 + Math.random() * 1.5, v: 4 + Math.random() * 8, p: Math.random() * 6.28 })); };
    size(); window.addEventListener('resize', size);
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let last = performance.now();
    (function loop(now) {
      const dt = Math.min(0.1, (now - last) / 1000); last = now;
      x.clearRect(0, 0, W, H);
      const day = 1 - parseFloat(getComputedStyle(root).getPropertyValue('--stars') || 0);
      x.fillStyle = 'rgba(255,236,190,' + (0.12 + 0.5 * day) + ')';
      for (const p of P) {
        p.y -= p.v * dt * 0.35; p.x += Math.sin((p.p += dt * 0.5)) * 6 * dt;
        if (p.y < -4) { p.y = H + 4; p.x = Math.random() * W; }
        x.beginPath(); x.arc(p.x, p.y, p.r, 0, 6.283); x.fill();
      }
      if (!document.hidden) requestAnimationFrame(loop); else document.addEventListener('visibilitychange', function f() { if (!document.hidden) { document.removeEventListener('visibilitychange', f); last = performance.now(); requestAnimationFrame(loop); } });
    })(last);
  }

  /* dust drifting through the whole room, visible in the light */
  function roomMotes() {
    const cv = Q.$('#rays .roommotes'); if (!cv) return;
    const x = cv.getContext('2d'); let W = 0, H = 0, P = [];
    const size = () => { W = cv.width = Math.max(1, innerWidth); H = cv.height = Math.max(1, innerHeight); P = Array.from({ length: 55 }, () => ({ x: Math.random() * W, y: Math.random() * H, r: 0.7 + Math.random() * 1.8, v: 3 + Math.random() * 7, p: Math.random() * 6.28, a: 0.25 + Math.random() * 0.6 })); };
    size(); window.addEventListener('resize', size);
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let last = performance.now();
    (function loop(now) {
      const dt = Math.min(0.1, (now - last) / 1000); last = now;
      x.clearRect(0, 0, W, H);
      const ra = parseFloat(getComputedStyle(root).getPropertyValue('--ray-a') || 0), rgb = getComputedStyle(root).getPropertyValue('--sunrgb') || '255,230,170';
      for (const p of P) {
        p.y -= p.v * dt * 0.4; p.x += (Math.sin((p.p += dt * 0.6)) * 8 + 5) * dt;
        if (p.y < -4) { p.y = H + 4; p.x = Math.random() * W; } if (p.x > W + 4) p.x = -4;
        const tw = 0.55 + 0.45 * Math.sin(p.p * 1.7);
        x.fillStyle = 'rgba(' + rgb + ',' + (ra * p.a * tw * 0.9).toFixed(3) + ')';
        x.beginPath(); x.arc(p.x, p.y, p.r, 0, 6.283); x.fill();
      }
      requestAnimationFrame(loop);
    })(last);
  }

  Q.scene = {
    start() {
      apply(); motes(); roomMotes();
      setInterval(() => { if (forced === null) apply(); }, 60000);
      const w = Q.$('#window');
      let n = 0; const stops = [7, 12, 17.5, 20, 2];
      w.addEventListener('click', () => { forced = stops[n++ % stops.length]; apply(); Q.toast('The light changes. It follows the real time again in a minute.'); clearTimeout(Q.scene._t); Q.scene._t = setTimeout(() => { forced = null; apply(); }, 60000); });
      Q.$('#cat').addEventListener('click', () => Q.toast('The cat has no notes on this.'));
    },
    refresh: apply,
  };
})();

;
/* Window manager: floating, draggable, minimisable windows that feel smooth. Stacked folders on phones, free-floating on wide screens. */
(function () {
  'use strict';
  const Q = window.Q;
  const wins = new Map(); // appId -> { el, app, minimised, z }
  let zTop = 10, order = [];

  const host = () => Q.$('#windows');
  const wide = () => innerWidth >= 900;

  function layout() {
    const h = host(); h.classList.toggle('free', wide()); h.classList.toggle('narrow', !wide());
    if (wide()) return;
    const open = order.filter(id => wins.has(id) && !wins.get(id).minimised);
    open.forEach((id, i) => { wins.get(id).el.style.setProperty('--peek', Math.min(3, open.length - 1 - i)); wins.get(id).el.style.zIndex = 20 + i; });
  }

  function placeFree(el, n) {
    const W = innerWidth, H = innerHeight - 110;
    const w = Math.min(780, W - 80), hh = Math.min(660, H - 40);
    Object.assign(el.style, { width: w + 'px', height: hh + 'px', left: Math.max(20, (W - w) / 2 + (n % 5) * 28 - 56) + 'px', top: 18 + (n % 5) * 26 + 'px' });
  }

  function focus(id) {
    const w = wins.get(id); if (!w) return;
    if (w.minimised) { w.minimised = false; w.el.classList.remove('min'); }
    order = order.filter(x => x !== id); order.push(id);
    w.el.style.zIndex = ++zTop;
    layout(); tabs();
  }

  function drag(bar, el) {
    let sx, sy, ox, oy, on = false;
    bar.addEventListener('pointerdown', e => {
      if (!wide() || e.target.closest('button')) return;
      on = true; sx = e.clientX; sy = e.clientY; ox = el.offsetLeft; oy = el.offsetTop; bar.setPointerCapture(e.pointerId);
      el.style.transition = 'none';
    });
    bar.addEventListener('pointermove', e => {
      if (!on) return;
      el.style.left = Q.clamp(ox + e.clientX - sx, -el.offsetWidth + 90, innerWidth - 90) + 'px';
      el.style.top = Q.clamp(oy + e.clientY - sy, 0, innerHeight - 90) + 'px';
    });
    const end = () => { on = false; el.style.transition = ''; };
    bar.addEventListener('pointerup', end); bar.addEventListener('pointercancel', end);
  }
  function resize(grip, el) {
    let sx, sy, ow, oh, on = false;
    grip.addEventListener('pointerdown', e => { on = true; sx = e.clientX; sy = e.clientY; ow = el.offsetWidth; oh = el.offsetHeight; grip.setPointerCapture(e.pointerId); el.style.transition = 'none'; e.stopPropagation(); });
    grip.addEventListener('pointermove', e => { if (!on) return; el.style.width = Math.max(340, ow + e.clientX - sx) + 'px'; el.style.height = Math.max(260, oh + e.clientY - sy) + 'px'; });
    const end = () => { on = false; el.style.transition = ''; };
    grip.addEventListener('pointerup', end); grip.addEventListener('pointercancel', end);
  }

  Q.wm = {
    open(app) {
      if (wins.has(app.id)) { focus(app.id); return; }
      const body = Q.h('div', { class: 'win-body' });
      const el = Q.h('section', { class: 'win', role: 'dialog', 'aria-label': app.name, dataset: { app: app.id } },
        Q.h('div', { class: 'win-bar' },
          Q.h('div', { class: 'win-title' }, app.name),
          Q.h('div', { class: 'win-btns' },
            Q.h('button', { type: 'button', 'aria-label': 'Minimise', onclick: () => Q.wm.minimise(app.id) }, '–'),
            Q.h('button', { type: 'button', 'aria-label': 'Close', onclick: () => Q.wm.close(app.id) }, '×'))),
        body, Q.h('div', { class: 'win-grip' }));
      el.style.background = app.bg || '#e9dcc0';
      el.addEventListener('pointerdown', () => { if (order[order.length - 1] !== app.id) focus(app.id); }, true);
      host().append(el);
      wins.set(app.id, { el, app, minimised: false, ctl: null });
      if (wide()) placeFree(el, wins.size - 1);
      const ob = Q.$('.dock-item[data-app="' + app.id + '"]');
      if (ob) { const a = ob.getBoundingClientRect(), w = el.getBoundingClientRect(); el.style.setProperty('--fx', a.left + a.width / 2 - (w.left + w.width / 2) + 'px'); el.style.setProperty('--fy', a.top + a.height / 2 - (w.top + w.height / 2) + 'px'); }
      drag(Q.$('.win-bar', el), el); resize(Q.$('.win-grip', el), el);
      order.push(app.id); focus(app.id);
      try { wins.get(app.id).ctl = app.mount(body, { win: el, close: () => Q.wm.close(app.id) }) || {}; }
      catch (e) { console.error(e); body.textContent = 'This part could not open.'; }
      markObj(app.id, true);
    },
    minimise(id) { const w = wins.get(id); if (!w) return; w.minimised = true; w.el.classList.add('min'); layout(); tabs(); },
    close(id) {
      const w = wins.get(id); if (!w) return;
      try { w.ctl && w.ctl.destroy && w.ctl.destroy(); } catch {}
      w.el.classList.add('closing'); wins.delete(id); order = order.filter(x => x !== id); markObj(id, false);
      setTimeout(() => w.el.remove(), 320); layout(); tabs();
    },
    closeAll() { [...wins.keys()].forEach(id => Q.wm.close(id)); },
    home() { [...wins.keys()].forEach(id => Q.wm.minimise(id)); },
    isOpen: id => wins.has(id),
    ctl: id => (wins.get(id) || {}).ctl,
    count: () => wins.size,
  };

  function markObj() {}

  function place() {
    const chev = Q.$('#chev'), on = Q.$('.dock-item.active');
    if (!on) { chev.hidden = true; return; }
    const r = on.getBoundingClientRect(), list = Q.$('#tabList').getBoundingClientRect();
    chev.hidden = r.right < list.left + 8 || r.left > list.right - 8;
    chev.style.left = r.left + r.width / 2 + 'px';
  }
  function tabs() {
    const top = order[order.length - 1];
    document.body.classList.toggle('has-win', wins.size > 0);
    for (const t of document.querySelectorAll('.dock-item')) {
      const id = t.dataset.app, w = wins.get(id);
      t.classList.toggle('open', !!w && !w.minimised); t.classList.toggle('tucked', !!w && w.minimised);
      t.classList.toggle('active', !!w && !w.minimised && id === top);
    }
    const on = Q.$('.dock-item.active'); if (on) on.scrollIntoView({ inline: 'nearest', block: 'nearest', behavior: 'smooth' });
    place(); setTimeout(place, 350);
  }
  Q.$('#tabList').addEventListener('scroll', place, { passive: true });
  Q.$('#chev').addEventListener('click', () => { const top = order[order.length - 1]; if (top) Q.wm.minimise(top); });
  Q.wm.refresh = tabs;
  Q.wm.toggle = app => {
    const w = wins.get(app.id);
    if (!w) Q.wm.open(app);
    else if (w.minimised) focus(app.id);
    else if (order[order.length - 1] === app.id) Q.wm.minimise(app.id);
    else focus(app.id);
  };

  window.addEventListener('resize', Q.debounce(() => {
    layout();
    if (wide()) for (const w of wins.values()) { const r = w.el.getBoundingClientRect(); if (r.right < 90 || r.left > innerWidth - 90 || !w.el.style.width) placeFree(w.el, 0); }
  }, 120));
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && Q.$('#modal').hidden) { const top = order[order.length - 1]; if (top && !wins.get(top).minimised) Q.wm.minimise(top); }
  });
  layout();
})();

;
/* Sign in / sign up card, plus the optional PIN lock that hides the desk on this device. */
(function () {
  'use strict';
  const Q = window.Q;

  Q.showAuth = function (message) {
    const el = Q.$('#auth'); el.hidden = false; el.replaceChildren();
    let mode = 'in';
    const name = Q.h('input', { id: 'authName', class: 'field', autocomplete: 'username', maxlength: 24, placeholder: 'your name' });
    const pw = Q.h('input', { id: 'authPw', class: 'field', type: 'password', autocomplete: 'current-password', placeholder: 'password' });
    const err = Q.h('div', { class: 'err', role: 'alert' }, message || '');
    const go = Q.h('button', { type: 'button', class: 'btn primary go' }, 'Come in');
    const segIn = Q.h('button', { type: 'button', class: 'on' }, 'I have a desk');
    const segUp = Q.h('button', { type: 'button' }, 'Make my desk');
    const sub = Q.h('p', { class: 'sub' }, 'Every person gets their own private desk.');
    const setMode = m => {
      mode = m; segIn.classList.toggle('on', m === 'in'); segUp.classList.toggle('on', m === 'up');
      go.textContent = m === 'in' ? 'Come in' : 'Make my desk'; pw.autocomplete = m === 'in' ? 'current-password' : 'new-password';
      sub.textContent = m === 'in' ? 'Every person gets their own private desk.' : 'Pick a name and a password you will remember. Nobody can reset it for you.'; err.textContent = '';
    };
    segIn.onclick = () => setMode('in'); segUp.onclick = () => setMode('up');
    const submit = async () => {
      err.textContent = ''; go.disabled = true;
      try {
        await Q.api('POST', mode === 'in' ? '/api/login' : '/api/signup', { name: name.value, password: pw.value });
        el.hidden = true; el.replaceChildren(); Q.emit('signedin');
      } catch (e) { err.textContent = e.message; }
      go.disabled = false;
    };
    go.onclick = submit;
    [name, pw].forEach(i => i.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); }));
    el.append(Q.h('div', { class: 'card' },
      Q.h('h1', {}, 'Quiet Desk'), sub,
      Q.h('div', { class: 'seg' }, segIn, segUp),
      Q.h('label', { for: 'authName' }, 'Name'), name,
      Q.h('label', { for: 'authPw' }, 'Password'), pw, err, go));
    setTimeout(() => name.focus(), 50);
  };

  /* ---- PIN lock (per device, kept in this browser only) ---- */
  const KEY = 'quietdesk.pin.' ;
  const sha = async s => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map(b => b.toString(16).padStart(2, '0')).join('');
  const store = {
    get(k) { try { return localStorage.getItem(KEY + k); } catch { return null; } },
    set(k, v) { try { v == null ? localStorage.removeItem(KEY + k) : localStorage.setItem(KEY + k, v); } catch {} },
  };
  const who = () => (Q.user ? Q.user.name.toLowerCase() : '');
  Q.pin = {
    enabled: () => !!store.get(who()),
    minutes: () => +(store.get(who() + '.min') || 5),
    setMinutes: m => store.set(who() + '.min', String(m)),
    async set(pin) { store.set(who(), pin ? await sha(who() + ':' + pin) : null); },
    async check(pin) { return (await sha(who() + ':' + pin)) === store.get(who()); },
  };
  let hiddenAt = 0;
  Q.lock = function () {
    if (!Q.pin.enabled()) return;
    const el = Q.$('#lock'); if (!el.hidden) return;
    el.hidden = false; el.replaceChildren();
    el.style.cssText = 'position:fixed;inset:0;z-index:80;display:grid;place-items:center;padding:20px;background:#1a110a var(--tex-leather);';
    const dots = Q.h('div', { style: { display: 'flex', gap: '12px', justifyContent: 'center', margin: '8px 0 18px', minHeight: '16px' } });
    let val = '';
    const draw = () => dots.replaceChildren(...Array.from({ length: Math.max(4, val.length) }, (_, i) => Q.h('i', { style: { width: '13px', height: '13px', borderRadius: '50%', border: '1.5px solid #6a4a2a', background: i < val.length ? '#f2e2bd' : 'transparent' } })));
    const msg = Q.h('div', { style: { font: '700 18px var(--font-hand)', color: '#e9c98f', textAlign: 'center', minHeight: '24px' } }, 'Locked');
    const press = async d => {
      if (d === 'x') { val = val.slice(0, -1); draw(); return; }
      if (val.length >= 10) return; val += d; draw();
      if (val.length >= 4 && await Q.pin.check(val)) { el.hidden = true; el.replaceChildren(); return; }
      if (val.length >= 6 && !(await Q.pin.check(val))) { msg.textContent = 'Not that one.'; val = ''; draw(); setTimeout(() => (msg.textContent = 'Locked'), 1400); }
    };
    const pad = Q.h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(3, 68px)', gap: '12px', justifyContent: 'center' } },
      ...['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', 'x'].map(d => d === '' ? Q.h('i') : Q.h('button', { type: 'button', 'aria-label': d === 'x' ? 'Delete' : d, onclick: () => press(d),
        style: { height: '58px', borderRadius: '50%', border: '1px solid rgba(240,217,168,.35)', background: 'rgba(240,217,168,.1)', color: '#f6e5bd', font: '700 24px var(--font-hand)' } }, d === 'x' ? '⌫' : d)));
    el.append(Q.h('div', {}, Q.h('div', { style: { font: '700 40px var(--font-hand)', color: '#f6e5bd', textAlign: 'center' } }, 'Quiet Desk'), msg, dots, pad,
      Q.h('div', { style: { textAlign: 'center', marginTop: '18px' } }, Q.h('button', { type: 'button', class: 'btn small', onclick: () => Q.api('POST', '/api/logout').then(() => location.reload()) }, 'Sign out instead'))));
    draw();
  };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) hiddenAt = Date.now();
    else if (Q.user && Q.pin.enabled() && hiddenAt && Date.now() - hiddenAt > Q.pin.minutes() * 60000) Q.lock();
  });
})();

;
/* Writing apps: Diary, Dream log, Letters (one shared entry engine), the Book, and Time capsules. */
(function () {
  'use strict';
  const Q = window.Q, h = Q.h, S = Q.store;

  Q.MOODS = [
    { id: 'calm', c: '#6f9d94' }, { id: 'happy', c: '#e0ae3c' }, { id: 'grateful', c: '#d58762' },
    { id: 'tired', c: '#8a85a8' }, { id: 'restless', c: '#c4604f' }, { id: 'sad', c: '#5a79a6' },
  ];
  const moodColor = id => (Q.MOODS.find(m => m.id === id) || {}).c || '#a99a80';

  /* ---------- shared bits ---------- */
  const ui = (Q.ui = {});
  ui.empty = (t, s) => h('div', { class: 'empty' }, h('b', {}, t), s ? h('span', {}, s) : null);
  ui.chips = (opts, sel, multi, onchange) => {
    const wrap = h('div', { class: 'chips' });
    const draw = () => {
      wrap.replaceChildren(...opts.map(o => {
        const on = multi ? sel.includes(o.id) : sel === o.id;
        return h('button', { type: 'button', class: 'chip' + (on ? ' on' : ''), style: o.c ? { '--c': o.c } : null, onclick: () => {
          if (multi) sel = on ? sel.filter(x => x !== o.id) : [...sel, o.id]; else sel = on ? null : o.id;
          onchange(sel); draw();
        } }, o.label || o.id);
      }));
    };
    draw(); return wrap;
  };
  /* attachments: images and audio the person adds. getIds/setIds read and write an array of media ids */
  ui.attach = function (getIds, setIds, accept = 'image/*,audio/*') {
    const wrap = h('div', { class: 'att' }), grid = h('div', { class: 'att-grid' });
    async function draw() {
      grid.replaceChildren();
      for (const id of getIds()) {
        const cell = h('div', { class: 'att-cell' });
        grid.append(cell);
        const rec = await S.getBig(id).catch(() => null), url = rec && (await Q.media.url(id));
        if (!rec || !url) { cell.append(h('span', { class: 'att-miss' }, 'Missing file')); }
        else if (rec.t.startsWith('image/')) cell.append(h('img', { src: url, alt: rec.n || 'Attached image', onclick: () => window.open(url, '_blank') }));
        else cell.append(h('div', { class: 'att-audio' }, h('small', {}, rec.n || 'Audio'), h('audio', { controls: true, src: url, preload: 'none' })));
        cell.append(h('button', { type: 'button', class: 'att-x', 'aria-label': 'Remove attachment', onclick: async () => {
          if (!(await Q.confirm('Remove this file?', 'It is deleted from your desk too.', 'Remove'))) return;
          Q.media.remove(id); setIds(getIds().filter(x => x !== id)); draw();
        } }, '×'));
      }
    }
    wrap.append(grid, h('button', { type: 'button', class: 'btn small', onclick: async () => {
      const files = await Q.pickFiles(accept); const next = [...getIds()];
      for (const f of files) { try { next.push(await Q.media.add(f)); } catch (e) { Q.toast(e.message); } }
      setIds(next); draw();
    } }, '+ Attach image or audio'));
    draw(); return wrap;
  };
  ui.bar = (...k) => h('div', { class: 'tb' }, ...k);
  ui.back = fn => h('button', { type: 'button', class: 'btn small', onclick: fn }, '‹ Back');
  ui.grow = () => h('span', { class: 'grow' });

  /* ---------- shared entry engine ---------- */
  function entryApp(cfg) {
    return {
      id: cfg.id, name: cfg.name, label: cfg.label, bg: cfg.bg,
      mount(body) {
        let view = 'list', cur = null, q = '', filt = null, day = null, cal = false, month = new Date();
        const root = h('div', { class: 'app ' + cfg.cls }); body.append(root);
        const all = () => S.ids(cfg.prefix).map(k => S.docs[k]).filter(Boolean).sort((a, b) => b.t - a.t);
        const key = e => cfg.prefix + e.id;
        const snippet = e => (e.text || '').replace(/\s+/g, ' ').trim().slice(0, 150) || 'Empty page';

        function metaPill(e) {
          if (cfg.meta === 'mood' && e.mood) return h('span', { class: 'pill', style: { '--c': moodColor(e.mood) } }, e.mood);
          if (cfg.meta === 'tags' && (e.tags || []).length) return h('span', { class: 'pill' }, e.tags.join(' · '));
          if (cfg.meta === 'to' && e.to) return h('span', { class: 'pill' }, 'to ' + e.to);
          return null;
        }
        function listView() {
          const items = all().filter(e => (!q || (e.text + ' ' + (e.to || '')).toLowerCase().includes(q)) && (!filt || e.mood === filt || (e.tags || []).includes(filt)) && (!day || e.day === day));
          const search = h('input', { class: 'field sm', type: 'search', placeholder: 'Search…', value: q, 'aria-label': 'Search', oninput: ev => { q = ev.target.value.toLowerCase(); fillList(); } });
          const bar = ui.bar(search, cfg.calendar ? h('button', { type: 'button', class: 'btn small', onclick: () => { cal = !cal; render(); } }, cal ? 'List' : 'Calendar') : null,
            h('button', { type: 'button', class: 'btn small primary', onclick: () => create() }, '+ ' + cfg.newLabel));
          const opts = cfg.meta === 'mood' ? Q.MOODS.map(m => ({ id: m.id, c: m.c })) : cfg.meta === 'tags' ? cfg.tags.map(t => ({ id: t })) : null;
          const chips = opts ? ui.chips(opts, filt, false, v => { filt = v; fillList(); }) : null;
          const list = h('div', { class: 'list' });
          const dayChip = day ? h('button', { type: 'button', class: 'chip on', onclick: () => { day = null; render(); } }, Q.fmt.date(day + 'T12:00') + '  ×') : null;
          function fillList() {
            const its = all().filter(e => (!q || (e.text + ' ' + (e.to || '')).toLowerCase().includes(q)) && (!filt || e.mood === filt || (e.tags || []).includes(filt)) && (!day || e.day === day));
            list.replaceChildren(...(its.length ? its.map(e => h('button', { type: 'button', class: 'li', onclick: () => { cur = e; view = 'edit'; render(); } },
              h('div', { class: 'li-top' }, h('b', {}, Q.fmt.date(e.t)), metaPill(e)), h('p', {}, snippet(e)),
              (e.media || []).length ? h('small', {}, (e.media.length) + ' attached') : null)) : [ui.empty(cfg.emptyTitle, cfg.emptyText)]));
          }
          fillList();
          if (cal) return [bar, chips, dayChip, calendar()];
          return [bar, chips, dayChip, list];
        }
        function calendar() {
          const y = month.getFullYear(), m = month.getMonth(), first = new Date(y, m, 1).getDay(), days = new Date(y, m + 1, 0).getDate();
          const by = {}; all().forEach(e => (by[e.day] = by[e.day] || []).push(e));
          const grid = h('div', { class: 'cal-grid' }, ...['S', 'M', 'T', 'W', 'T', 'F', 'S'].map(d => h('i', { class: 'cal-h' }, d)), ...Array.from({ length: first }, () => h('i')));
          for (let d = 1; d <= days; d++) {
            const k = y + '-' + String(m + 1).padStart(2, '0') + '-' + String(d).padStart(2, '0'), es = by[k];
            grid.append(h('button', { type: 'button', class: 'cal-d' + (k === Q.dayKey() ? ' today' : ''), disabled: !es, onclick: () => { day = k; cal = false; render(); } }, h('span', {}, d),
              es ? h('u', { style: { '--c': moodColor(es[0].mood) } }) : null));
          }
          return h('div', { class: 'cal' }, h('div', { class: 'cal-nav' },
            h('button', { type: 'button', class: 'btn small', 'aria-label': 'Previous month', onclick: () => { month = new Date(y, m - 1, 1); render(); } }, '‹'),
            h('b', {}, month.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })),
            h('button', { type: 'button', class: 'btn small', 'aria-label': 'Next month', onclick: () => { month = new Date(y, m + 1, 1); render(); } }, '›')), grid);
        }
        function editView() {
          const e = cur;
          const words = h('span', { class: 'sm-note' });
          const upd = () => { words.textContent = Q.fmt.words(e.text) + ' words'; };
          const ta = h('textarea', { class: 'lined', id: 'entryText', placeholder: cfg.placeholder, 'aria-label': 'Write here', spellcheck: true, oninput: ev => { e.text = ev.target.value; e.edited = Date.now(); S.queue(key(e)); upd(); } });
          ta.value = e.text || ''; upd();
          const dateIn = h('input', { class: 'field sm date', type: 'date', value: e.day, 'aria-label': 'Date', onchange: ev => { if (ev.target.value) { e.day = ev.target.value; e.t = new Date(ev.target.value + 'T' + new Date(e.t).toTimeString().slice(0, 8)).getTime(); S.queue(key(e)); } } });
          let meta = null;
          if (cfg.meta === 'mood') meta = ui.chips(Q.MOODS.map(m => ({ id: m.id, c: m.c })), e.mood || null, false, v => { e.mood = v; S.queue(key(e)); });
          if (cfg.meta === 'tags') meta = ui.chips(cfg.tags.map(t => ({ id: t })), e.tags || [], true, v => { e.tags = v; S.queue(key(e)); });
          if (cfg.meta === 'to') meta = h('input', { class: 'field', placeholder: 'Dear…', maxlength: 60, value: e.to || '', 'aria-label': 'Who is it for', oninput: ev => { e.to = ev.target.value; S.queue(key(e)); } });
          const att = ui.attach(() => e.media || [], ids => { e.media = ids; S.queue(key(e)); });
          const del = h('button', { type: 'button', class: 'btn small danger', onclick: async () => {
            if (!(await Q.confirm(cfg.delTitle, 'This cannot be undone.', cfg.delWord))) return;
            (e.media || []).forEach(Q.media.remove); S.del(key(e)); cur = null; view = 'list'; render();
          } }, cfg.delWord);
          setTimeout(() => { if (!e.text) ta.focus(); }, 60);
          return [ui.bar(ui.back(() => { if (!e.text && !(e.media || []).length) { S.del(key(e)); } view = 'list'; render(); }), dateIn, ui.grow(), del), meta, h('div', { class: 'ed' }, ta), att, h('div', { class: 'foot' }, words, h('span', { class: 'sm-note' }, cfg.foot || ''))];
        }
        function create(extra) {
          const e = { id: Q.uid(), t: Date.now(), day: Q.dayKey(), text: '', media: [], ...(cfg.blank || {}), ...(extra || {}) };
          S.set(cfg.prefix + e.id, e); cur = e; view = 'edit'; render();
        }
        function render() { root.replaceChildren(...(view === 'list' ? listView() : editView()).filter(Boolean)); }
        render();
        return {
          handle(arg) {
            if (arg && arg.prompt) create({ text: arg.prompt + '\n\n' });
            else if (arg && arg.id) { const e = S.docs[cfg.prefix + arg.id]; if (e) { cur = e; view = 'edit'; render(); } }
          },
        };
      },
    };
  }

  Q.registerApp(entryApp({
    id: 'diary', name: 'Diary', label: 'Diary', cls: 'a-diary', bg: '#d8c7a3', prefix: 'diary-', meta: 'mood', calendar: true,
    newLabel: 'New page', placeholder: 'Dear diary…', emptyTitle: 'A clean first page', emptyText: 'Tap New page and write whatever is on your mind.',
    delTitle: 'Tear out this page?', delWord: 'Tear out', foot: 'Saves as you write',
  }));
  Q.registerApp(entryApp({
    id: 'dreams', name: 'Dream log', label: 'Dreams', cls: 'a-dreams', bg: '#2b3159', prefix: 'dream-', meta: 'tags', tags: ['weird', 'calm', 'scary', 'vivid', 'lucid', 'blurry', 'flying', 'recurring'],
    newLabel: 'New dream', placeholder: 'Write it down before it fades…', emptyTitle: 'No dreams caught yet', emptyText: 'Keep this open at night and write the dream as soon as you wake.',
    delTitle: 'Forget this dream?', delWord: 'Forget', foot: 'Saves as you write',
  }));
  Q.registerApp(entryApp({
    id: 'letters', name: 'Unsent letters', label: 'Letters', cls: 'a-letters', bg: '#e4d6b4', prefix: 'letter-', meta: 'to', blank: { to: '' },
    newLabel: 'New letter', placeholder: 'Say everything you never sent…', emptyTitle: 'The drawer is empty', emptyText: 'Write the letter you cannot send. It stays here, only for you.',
    delTitle: 'Burn this letter?', delWord: 'Burn it', foot: 'Never sent',
  }));

  /* ---------- the Book ---------- */
  Q.registerApp({
    id: 'book', name: 'My book', label: 'Book', bg: '#e6dcc4',
    mount(body) {
      let book = null, ci = 0;
      const root = h('div', { class: 'app a-book' }); body.append(root);
      const books = () => S.ids('book-').map(k => S.docs[k]).filter(Boolean).sort((a, b) => b.t - a.t);
      const bwords = b => b.chapters.reduce((n, c) => n + Q.fmt.words(c.text), 0);
      const save = () => S.queue('book-' + book.id);
      function shelf() {
        const bs = books();
        root.replaceChildren(ui.bar(h('b', { class: 'tb-title' }, 'Your shelf'), ui.grow(), h('button', { type: 'button', class: 'btn small primary', onclick: async () => {
          const title = await Q.ask('Name your book', { label: 'You can change it any time.', ok: 'Start writing', value: '' }); if (title === null) return;
          const b = { id: Q.uid(), t: Date.now(), title: title.trim() || 'Untitled book', chapters: [{ id: Q.uid(), title: 'Chapter 1', text: '' }] };
          S.set('book-' + b.id, b); book = b; ci = 0; editor();
        } }, '+ New book')),
        bs.length ? h('div', { class: 'shelf' }, ...bs.map((b, i) => h('button', { type: 'button', class: 'spine', style: { '--k': ['#5a3420', '#3d4a3a', '#4a3350', '#6b3a2a', '#2f3f55'][i % 5] }, onclick: () => { book = b; ci = 0; editor(); } },
          h('b', {}, b.title), h('small', {}, b.chapters.length + ' ch · ' + bwords(b).toLocaleString() + ' words')))) : ui.empty('No book yet', 'Start one. Add chapters as you go. It saves while you type.'));
      }
      function editor() {
        const c = book.chapters[ci];
        const title = h('input', { class: 'field ch-title', value: c.title, 'aria-label': 'Chapter title', maxlength: 80, oninput: e => { c.title = e.target.value; save(); } });
        const ta = h('textarea', { class: 'bookpage', placeholder: 'Once upon a time…', 'aria-label': 'Chapter text', spellcheck: true, oninput: e => { c.text = e.target.value; save(); count(); } }); ta.value = c.text;
        const wc = h('span', { class: 'sm-note' }); const count = () => { wc.textContent = Q.fmt.words(c.text).toLocaleString() + ' words here · ' + bwords(book).toLocaleString() + ' in the book'; }; count();
        const strip = h('div', { class: 'strip' }, ...book.chapters.map((x, i) => h('button', { type: 'button', class: 'chip' + (i === ci ? ' on' : ''), onclick: () => { ci = i; editor(); } }, x.title || 'Untitled')),
          h('button', { type: 'button', class: 'chip add', 'aria-label': 'Add chapter', onclick: () => { book.chapters.push({ id: Q.uid(), title: 'Chapter ' + (book.chapters.length + 1), text: '' }); ci = book.chapters.length - 1; save(); editor(); } }, '+'));
        const move = d => { const j = ci + d; if (j < 0 || j >= book.chapters.length) return; [book.chapters[ci], book.chapters[j]] = [book.chapters[j], book.chapters[ci]]; ci = j; save(); editor(); };
        root.replaceChildren(
          ui.bar(ui.back(() => { shelf(); }), h('button', { type: 'button', class: 'tb-title link', onclick: async () => { const t = await Q.ask('Book title', { value: book.title }); if (t !== null && t.trim()) { book.title = t.trim(); save(); editor(); } } }, book.title), ui.grow(),
            h('button', { type: 'button', class: 'btn small', onclick: () => {
              const txt = book.title + '\n\n' + book.chapters.map(x => x.title + '\n\n' + x.text).join('\n\n\n');
              const a = h('a', { href: URL.createObjectURL(new Blob([txt], { type: 'text/plain' })), download: (book.title.replace(/[^\w -]+/g, '') || 'book') + '.txt' }); document.body.append(a); a.click(); a.remove(); Q.toast('Downloaded as a text file.');
            } }, 'Download')),
          strip, title, h('div', { class: 'ed book' }, ta),
          h('div', { class: 'foot' }, wc, h('span', { class: 'foot-btns' },
            h('button', { type: 'button', class: 'btn small', 'aria-label': 'Move chapter earlier', disabled: ci === 0, onclick: () => move(-1) }, '↑'),
            h('button', { type: 'button', class: 'btn small', 'aria-label': 'Move chapter later', disabled: ci === book.chapters.length - 1, onclick: () => move(1) }, '↓'),
            h('button', { type: 'button', class: 'btn small danger', onclick: async () => {
              if (book.chapters.length === 1) { if (!(await Q.confirm('Delete the whole book?', 'This is its only chapter. The book will be deleted.', 'Delete book'))) return; S.del('book-' + book.id); book = null; shelf(); return; }
              if (!(await Q.confirm('Delete this chapter?', 'This cannot be undone.', 'Delete'))) return;
              book.chapters.splice(ci, 1); ci = Math.max(0, ci - 1); save(); editor();
            } }, 'Delete chapter'))));
      }
      shelf();
    },
  });

  /* ---------- Time capsules ---------- */
  Q.registerApp({
    id: 'capsule', name: 'Time capsule', label: 'Capsule', bg: '#bdb6a5',
    mount(body) {
      const root = h('div', { class: 'app a-capsule' }); body.append(root);
      const dayMs = 86400000;
      function draw() {
        const items = S.ids('capsule-').map(k => S.docs[k]).filter(Boolean).sort((a, b) => a.open - b.open);
        root.replaceChildren(ui.bar(h('b', { class: 'tb-title' }, 'Sealed until later'), ui.grow(), h('button', { type: 'button', class: 'btn small primary', onclick: add }, '+ Seal one')),
          items.length ? h('div', { class: 'list' }, ...items.map(c => {
            const ready = Date.now() >= c.open, left = Math.ceil((c.open - Date.now()) / dayMs);
            return h('div', { class: 'li capsule' + (ready ? ' ready' : '') },
              h('div', { class: 'li-top' }, h('b', {}, c.title || 'Untitled'), h('span', { class: 'pill' }, ready ? 'Ready' : 'Opens in ' + left + (left === 1 ? ' day' : ' days'))),
              h('small', {}, 'Sealed ' + Q.fmt.date(c.t) + ' · opens ' + Q.fmt.date(c.open)),
              ready ? h('p', { class: 'cap-text' }, c.text) : h('p', { class: 'locked' }, 'Locked. Come back on the date.'),
              h('div', { class: 'row-end' }, h('button', { type: 'button', class: 'btn small danger', onclick: async () => {
                if (!(await Q.confirm('Delete this capsule?', ready ? 'This cannot be undone.' : 'It has not opened yet. Deleting loses it for good.', 'Delete'))) return;
                S.del('capsule-' + c.id); draw();
              } }, 'Delete')));
          })) : ui.empty('Nothing sealed', 'Write a message to your future self and pick the day it opens.'));
      }
      async function add() {
        const r = await Q.modal(close => {
          const t = h('input', { class: 'field', placeholder: 'Title', maxlength: 60, 'aria-label': 'Title' });
          const x = h('textarea', { class: 'field', rows: 5, placeholder: 'Dear future me…', 'aria-label': 'Message' });
          const d = h('input', { class: 'field', type: 'date', 'aria-label': 'Open on' });
          const tom = new Date(Date.now() + dayMs); d.min = Q.dayKey(tom); d.value = Q.dayKey(new Date(Date.now() + 30 * dayMs));
          return h('div', { class: 'card' }, h('h2', {}, 'Seal a capsule'), t, x, h('p', { style: { margin: '10px 0 2px' } }, 'Opens on'), d,
            h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn', onclick: () => close(null) }, 'Cancel'),
              h('button', { type: 'button', class: 'btn primary', onclick: () => { if (!x.value.trim() || !d.value) { Q.toast('Add a message and a date.'); return; } close({ title: t.value.trim(), text: x.value, open: new Date(d.value + 'T00:00').getTime() }); } }, 'Seal it')));
        });
        if (!r) return;
        const c = { id: Q.uid(), t: Date.now(), ...r }; S.set('capsule-' + c.id, c); draw(); Q.toast('Sealed.');
      }
      draw();
    },
  });
})();

;
/* Sketchbook: ink-only pen on old paper. Pages live in series (or loose "Ideas"). */
(function () {
  'use strict';
  const Q = window.Q, h = Q.h, S = Q.store, ui = Q.ui;
  const W = 1000, H = 1300;
  const SIZES = [2, 4, 7, 11, 17, 26];
  const INKS = [{ c: '#17120d', n: 'Black ink' }, { c: '#5b3a1e', n: 'Sepia ink' }, { c: '#1e2a4a', n: 'Blue-black ink' }];

  function paintStroke(x, s) {
    const p = s.p; if (!p.length) return;
    x.strokeStyle = x.fillStyle = s.c; x.lineCap = x.lineJoin = 'round';
    if (p.length < 2) { x.beginPath(); x.arc(p[0][0], p[0][1], (s.s * (p[0][2] || 1)) / 2, 0, 7); x.fill(); return; }
    const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    for (let i = 1; i < p.length; i++) {
      const a = i === 1 ? p[0] : mid(p[i - 1], p[i]), b = i === p.length - 1 ? p[i] : mid(p[i], p[i + 1]);
      x.lineWidth = s.s * (p[i][2] || 1);
      x.beginPath(); x.moveTo(a[0], a[1]); x.quadraticCurveTo(p[i][0], p[i][1], b[0], b[1]); x.stroke();
    }
  }
  const paint = (x, strokes) => strokes.forEach(s => paintStroke(x, s));
  function distSeg(px, py, a, b) {
    const dx = b[0] - a[0], dy = b[1] - a[1], l = dx * dx + dy * dy;
    const t = l ? Q.clamp(((px - a[0]) * dx + (py - a[1]) * dy) / l, 0, 1) : 0;
    return Math.hypot(px - (a[0] + t * dx), py - (a[1] + t * dy));
  }

  Q.registerApp({
    id: 'sketch', name: 'Sketchbook', label: 'Sketch', bg: '#cdb98d',
    mount(body) {
      const root = h('div', { class: 'app a-sketch' }); body.append(root);
      let ser = 'All', page = null, ro = null;
      const tool = { size: 2, ink: 0, erase: false };
      const pages = () => S.ids('sk-').map(k => S.docs[k]).filter(Boolean).sort((a, b) => b.t - a.t);
      const seriesOf = p => p.series || 'Ideas';
      const names = () => [...new Set(pages().map(seriesOf))].sort();
      const key = p => 'sk-' + p.id;

      function newPage(series) {
        const p = { id: Q.uid(), t: Date.now(), series, strokes: [] };
        S.set(key(p), p); page = p; drawView();
      }

      /* ---------- gallery ---------- */
      function gallery() {
        if (ro) { ro.disconnect(); ro = null; }
        const list = pages().filter(p => ser === 'All' || seriesOf(p) === ser);
        const opts = [{ id: 'All' }, ...names().map(n => ({ id: n }))];
        const grid = h('div', { class: 'thumbs' }, ...list.map(p => {
          const cv = h('canvas', { width: 180, height: 234 }); const x = cv.getContext('2d'); x.scale(0.18, 0.18); x.shadowColor = 'rgba(0,0,0,.25)'; paint(x, p.strokes);
          return h('button', { type: 'button', class: 'thumb', onclick: () => { page = p; drawView(); } }, h('span', { class: 'thumb-paper' }, cv), h('small', {}, seriesOf(p) + ' · ' + Q.fmt.short(p.t)));
        }));
        root.replaceChildren(...[
          ui.bar(h('b', { class: 'tb-title' }, 'Sketchbook'), ui.grow(),
            h('button', { type: 'button', class: 'btn small', onclick: async () => { const n = await Q.ask('New series', { label: 'A series is a set of drawings that belong together.', ok: 'Start it' }); if (n && n.trim()) newPage(n.trim().slice(0, 40)); } }, '+ Series'),
            h('button', { type: 'button', class: 'btn small primary', onclick: () => newPage(ser === 'All' ? 'Ideas' : ser) }, '+ Page')),
          ui.chips(opts, ser, false, v => { ser = v || 'All'; gallery(); }),
          ser !== 'All' ? ui.bar(h('small', { class: 'sm-note' }, list.length + (list.length === 1 ? ' page' : ' pages')), ui.grow(),
            h('button', { type: 'button', class: 'btn small', onclick: async () => { const n = await Q.ask('Rename series', { value: ser }); if (n && n.trim()) { pages().filter(p => seriesOf(p) === ser).forEach(p => { p.series = n.trim().slice(0, 40); S.queue(key(p)); }); ser = n.trim().slice(0, 40); gallery(); } } }, 'Rename'),
            h('button', { type: 'button', class: 'btn small danger', onclick: async () => { if (!(await Q.confirm('Delete series "' + ser + '"?', 'All ' + list.length + ' pages in it will be deleted.', 'Delete all'))) return; list.forEach(p => S.del(key(p))); ser = 'All'; gallery(); } }, 'Delete series')) : null,
          list.length ? grid : ui.empty('Blank paper', 'Tap + Page to start drawing. Keep loose ideas in Ideas, or start a series.')].filter(Boolean));
      }

      /* ---------- drawing ---------- */
      function drawView() {
        const p = page, k = key(p);
        let undo = [], cv, x, sheet, sc = 1, cur = null, last = null, erasing = false;
        const snap = () => { undo.push(p.strokes.slice()); if (undo.length > 40) undo.shift(); };
        const redraw = () => { x.setTransform(sc, 0, 0, sc, 0, 0); x.clearRect(0, 0, W, H); x.shadowColor = 'rgba(0,0,0,.28)'; x.shadowBlur = 0.6 * (devicePixelRatio || 1); paint(x, p.strokes); };
        const fit = () => {
          const st = sheet.parentElement, w = st.clientWidth - 16, hh = st.clientHeight - 16; if (w < 50 || hh < 50) return;
          const cw = Math.min(w, (hh * W) / H), ch = (cw * H) / W, dpr = devicePixelRatio || 1;
          sheet.style.width = cw + 'px'; sheet.style.height = ch + 'px'; cv.width = Math.round(cw * dpr); cv.height = Math.round(ch * dpr); sc = (cw * dpr) / W; redraw();
        };
        const pos = (e, prev) => {
          const r = cv.getBoundingClientRect(), px = ((e.clientX - r.left) / r.width) * W, py = ((e.clientY - r.top) / r.height) * H;
          let w;
          if (e.pointerType === 'pen' && e.pressure > 0) w = 0.55 + 0.9 * e.pressure;
          else { const t = prev ? (prev[0] - px) ** 2 + (prev[1] - py) ** 2 : 0, v = Math.sqrt(t) / 12; w = Q.clamp(1.25 - v * 0.35, 0.55, 1.25); if (prev) w = prev[2] * 0.7 + w * 0.3; else w = 1; }
          return [Math.round(px * 10) / 10, Math.round(py * 10) / 10, Math.round(w * 100) / 100];
        };
        const eraseAt = pt => {
          const r = 22, before = p.strokes.length;
          p.strokes = p.strokes.filter(s => !s.p.some((q, i) => Math.hypot(q[0] - pt[0], q[1] - pt[1]) < r + s.s / 2 || (i && distSeg(pt[0], pt[1], s.p[i - 1], q) < r + s.s / 2)));
          if (p.strokes.length !== before) { redraw(); S.queue(k); }
        };
        const down = e => {
          if (e.button > 0) return; e.preventDefault(); cv.setPointerCapture(e.pointerId);
          const pt = pos(e, null); erasing = tool.erase; snap();
          if (erasing) { eraseAt(pt); return; }
          cur = { c: INKS[tool.ink].c, s: SIZES[tool.size], p: [pt] }; last = pt;
          x.setTransform(sc, 0, 0, sc, 0, 0); paintStroke(x, cur);
        };
        const move = e => {
          if (!cur && !erasing) return;
          const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
          for (const ev of evs.length ? evs : [e]) {
            const pt = pos(ev, last);
            if (erasing) { eraseAt(pt); continue; }
            if (Math.hypot(pt[0] - last[0], pt[1] - last[1]) < 1.2) continue;
            cur.p.push(pt); x.lineWidth = cur.s * pt[2]; x.strokeStyle = cur.c; x.lineCap = 'round';
            x.beginPath(); x.moveTo(last[0], last[1]); x.lineTo(pt[0], pt[1]); x.stroke(); last = pt;
          }
        };
        const up = () => {
          if (cur) { p.strokes.push(cur); cur = null; redraw(); S.queue(k); }
          if (erasing) { erasing = false; } last = null;
          if (undo.length && undo[undo.length - 1].length === p.strokes.length && !cur) { /* nothing changed */ if (undo[undo.length - 1].every((s, i) => s === p.strokes[i])) undo.pop(); }
        };

        cv = h('canvas', { class: 'ink-canvas', 'aria-label': 'Drawing page' });
        x = cv.getContext('2d');
        cv.addEventListener('pointerdown', down); cv.addEventListener('pointermove', move); cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
        sheet = h('div', { class: 'sheet' }, cv);
        const stage = h('div', { class: 'stage' }, sheet);

        const sizeBtns = SIZES.map((s, i) => h('button', { type: 'button', class: 'pen' + (!tool.erase && tool.size === i ? ' on' : ''), 'aria-label': 'Pen size ' + (i + 1), onclick: () => { tool.size = i; tool.erase = false; tools(); } }, h('i', { style: { width: 3 + i * 2.4 + 'px', height: 3 + i * 2.4 + 'px' } })));
        const inkBtns = INKS.map((n, i) => h('button', { type: 'button', class: 'inkdot' + (tool.ink === i ? ' on' : ''), style: { '--c': n.c }, 'aria-label': n.n, onclick: () => { tool.ink = i; tool.erase = false; tools(); } }));
        const eraser = h('button', { type: 'button', class: 'btn small' + (tool.erase ? ' primary' : ''), onclick: () => { tool.erase = !tool.erase; tools(); } }, 'Erase');
        const toolRow = h('div', { class: 'tb tools' });
        function tools() { toolRow.replaceChildren(...sizeBtns.map((b, i) => (b.className = 'pen' + (!tool.erase && tool.size === i ? ' on' : ''), b)), h('span', { class: 'sep' }), ...inkBtns.map((b, i) => (b.className = 'inkdot' + (tool.ink === i ? ' on' : ''), b)), h('span', { class: 'sep' }), (eraser.className = 'btn small' + (tool.erase ? ' primary' : ''), eraser)); cv.style.cursor = tool.erase ? 'cell' : 'crosshair'; }
        tools();

        const sibs = pages().filter(q => seriesOf(q) === seriesOf(p)).reverse(), idx = sibs.indexOf(p);
        const go = d => { const n = sibs[idx + d]; if (n) { page = n; drawView(); } };
        const bar = ui.bar(
          ui.back(() => { if (!p.strokes.length && undo.length === 0) S.del(k); gallery(); }),
          h('button', { type: 'button', class: 'btn small', onclick: async () => { const n = await Q.ask('Which series is this page in?', { value: seriesOf(p), hint: 'Type a new name to start another series, or "Ideas" for loose pages.' }); if (n && n.trim()) { p.series = n.trim().slice(0, 40); S.queue(k); drawView(); } } }, seriesOf(p)),
          h('button', { type: 'button', class: 'btn small', 'aria-label': 'Previous page', disabled: idx <= 0, onclick: () => go(-1) }, '‹'),
          h('small', { class: 'sm-note' }, (idx + 1) + '/' + sibs.length),
          h('button', { type: 'button', class: 'btn small', 'aria-label': 'Next page', disabled: idx >= sibs.length - 1, onclick: () => go(1) }, '›'),
          ui.grow(),
          h('button', { type: 'button', class: 'btn small', 'aria-label': 'Undo', onclick: () => { if (undo.length) { p.strokes = undo.pop(); redraw(); S.queue(k); } } }, 'Undo'),
          h('button', { type: 'button', class: 'btn small', onclick: () => {
            const c = document.createElement('canvas'); c.width = W; c.height = H; const g = c.getContext('2d'); g.fillStyle = '#e8d6a8'; g.fillRect(0, 0, W, H); paint(g, p.strokes);
            c.toBlob(b => { const a = h('a', { href: URL.createObjectURL(b), download: 'sketch.png' }); document.body.append(a); a.click(); a.remove(); });
          } }, 'Save'),
          h('button', { type: 'button', class: 'btn small danger', onclick: async () => { if (!(await Q.confirm('Delete this page?', 'The drawing will be gone for good.', 'Delete'))) return; S.del(k); gallery(); } }, 'Delete'));
        root.replaceChildren(bar, toolRow, stage);
        ro = new ResizeObserver(fit); ro.observe(stage); fit();
      }

      gallery();
      return { destroy() { if (ro) ro.disconnect(); } };
    },
  });
})();

;
/* Things you arrange and collect: sticky notes, quote jar, collage board, polaroid wall, playlist shelf. */
(function () {
  'use strict';
  const Q = window.Q, h = Q.h, S = Q.store, ui = Q.ui;
  const doc = (id, def) => { if (!S.docs[id]) S.docs[id] = def; return S.docs[id]; };

  /* generic drag helper: moves el inside its offset parent, calls done() on release */
  function draggable(el, handle, onStart, done) {
    let sx, sy, ox, oy, on = false;
    handle.addEventListener('pointerdown', e => {
      if (e.target.closest('button, textarea, input')) return;
      on = true; sx = e.clientX; sy = e.clientY; ox = el.offsetLeft; oy = el.offsetTop; handle.setPointerCapture(e.pointerId); onStart && onStart();
    });
    handle.addEventListener('pointermove', e => {
      if (!on) return;
      el.style.left = Math.max(0, ox + e.clientX - sx) + 'px'; el.style.top = Math.max(0, oy + e.clientY - sy) + 'px';
    });
    const end = () => { if (!on) return; on = false; done(el.offsetLeft, el.offsetTop); };
    handle.addEventListener('pointerup', end); handle.addEventListener('pointercancel', end);
  }

  /* ---------- Sticky notes ---------- */
  const NOTE_C = ['#f3da62', '#f2a9b8', '#a9d3ee', '#b9dfa3', '#f5c08a'];
  Q.registerApp({
    id: 'notes', name: 'Sticky notes', label: 'Notes', bg: '#b98a58',
    mount(body) {
      const root = h('div', { class: 'app a-notes' }); body.append(root);
      const D = () => doc('notes', { items: [] });
      const board = h('div', { class: 'board' });
      const save = () => S.queue('notes');
      function noteEl(n) {
        const ta = h('textarea', { class: 'note-ta', 'aria-label': 'Sticky note', placeholder: 'Write…', maxlength: 600, oninput: e => { n.text = e.target.value; save(); } }); ta.value = n.text || '';
        const grab = h('div', { class: 'note-grab' }, h('span', {}), h('button', { type: 'button', class: 'note-x', 'aria-label': 'Delete note', onclick: async () => {
          if (n.text && n.text.trim() && !(await Q.confirm('Delete this note?', '', 'Delete'))) return;
          D().items = D().items.filter(i => i !== n); save(); el.remove();
        } }, '×'));
        const el = h('div', { class: 'note', style: { left: n.x + 'px', top: n.y + 'px', '--c': n.c, '--r': n.r + 'deg' } }, grab, ta);
        draggable(el, grab, () => { el.style.zIndex = ++z; }, (x, y) => { n.x = x; n.y = y; save(); });
        return el;
      }
      let z = 5;
      const draw = () => { board.replaceChildren(...D().items.map(noteEl)); if (!D().items.length) board.append(ui.empty('A bare board', 'Add a sticky note and put it anywhere.')); };
      root.append(ui.bar(h('b', { class: 'tb-title' }, 'Pin it up'), ui.grow(), ...NOTE_C.map(c => h('button', { type: 'button', class: 'swatch', style: { '--c': c }, 'aria-label': 'New note', onclick: () => {
        const sc = body.scrollTop, n = { id: Q.uid(), x: 20 + Math.round(Math.random() * 120), y: sc + 20 + Math.round(Math.random() * 100), text: '', c, r: Math.round((Math.random() - 0.5) * 8) };
        D().items.push(n); save(); draw(); setTimeout(() => { const t = board.lastChild.querySelector('textarea'); t && t.focus(); }, 30);
      } }))), board);
      draw();
    },
  });

  /* ---------- Quote jar ---------- */
  Q.registerApp({
    id: 'quotes', name: 'Quote jar', label: 'Quotes', bg: '#d9d0b6',
    mount(body) {
      const root = h('div', { class: 'app a-quotes' }); body.append(root);
      const D = () => doc('quotes', { items: [] });
      let pulled = null;
      async function form(q) {
        const r = await Q.modal(close => {
          const t = h('textarea', { class: 'field', rows: 4, placeholder: 'The line you love…', 'aria-label': 'Quote' }); t.value = q ? q.text : '';
          const by = h('input', { class: 'field', placeholder: 'Who said it (optional)', maxlength: 60, 'aria-label': 'Author', value: q ? q.by : '' });
          setTimeout(() => t.focus(), 30);
          return h('div', { class: 'card' }, h('h2', {}, q ? 'Edit quote' : 'Into the jar'), t, by,
            h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn', onclick: () => close(null) }, 'Cancel'),
              h('button', { type: 'button', class: 'btn primary', onclick: () => { if (t.value.trim()) close({ text: t.value.trim(), by: by.value.trim() }); } }, 'Save')));
        });
        if (!r) return;
        if (q) Object.assign(q, r); else D().items.unshift({ id: Q.uid(), t: Date.now(), ...r });
        S.queue('quotes'); draw();
      }
      function draw() {
        const items = D().items;
        root.replaceChildren(...[
          ui.bar(h('button', { type: 'button', class: 'btn small primary', disabled: !items.length, onclick: () => { pulled = items[Math.floor(Math.random() * items.length)]; draw(); } }, 'Pull one out'), ui.grow(), h('button', { type: 'button', class: 'btn small', onclick: () => form(null) }, '+ Add')),
          pulled && items.includes(pulled) ? h('blockquote', { class: 'pulled' }, h('p', {}, pulled.text), pulled.by ? h('cite', {}, '— ' + pulled.by) : null) : null,
          items.length ? h('div', { class: 'list' }, ...items.map(q => h('div', { class: 'li quote' }, h('p', {}, q.text), q.by ? h('small', {}, '— ' + q.by) : null,
            h('div', { class: 'row-end' }, h('button', { type: 'button', class: 'btn small', onclick: () => form(q) }, 'Edit'),
              h('button', { type: 'button', class: 'btn small danger', onclick: async () => { if (!(await Q.confirm('Remove this quote?', '', 'Remove'))) return; D().items = D().items.filter(i => i !== q); S.queue('quotes'); draw(); } }, 'Remove'))))) : ui.empty('The jar is empty', 'Save lines you love. Pull one out when you need it.')].filter(Boolean));
      }
      draw();
    },
  });

  /* ---------- Collage board ---------- */
  Q.registerApp({
    id: 'collage', name: 'Collage board', label: 'Collage', bg: '#b98a58',
    mount(body) {
      const root = h('div', { class: 'app a-collage' }); body.append(root);
      const D = () => doc('collage', { items: [] });
      const save = () => S.queue('collage');
      const board = h('div', { class: 'board big' });
      let sel = null, z = 5; const bar = h('div', { class: 'tb' });
      function bars() {
        const it = sel;
        bar.replaceChildren(
          h('button', { type: 'button', class: 'btn small', onclick: async () => {
            const files = (await Q.pickFiles('image/*')); let n = 0;
            for (const f of files) { try { const m = await Q.media.add(f); D().items.push({ id: Q.uid(), k: 'img', m, x: 20 + n * 24, y: body.scrollTop + 20 + n * 24, w: 150, r: Math.round((Math.random() - 0.5) * 12) }); n++; } catch (e) { Q.toast(e.message); } }
            save(); draw();
          } }, '+ Photo'),
          h('button', { type: 'button', class: 'btn small', onclick: async () => { const t = await Q.ask('Paper scrap', { multiline: true, ok: 'Pin it', label: 'A line, a word, a feeling.' }); if (t && t.trim()) { D().items.push({ id: Q.uid(), k: 'scrap', text: t.trim(), x: 30, y: body.scrollTop + 30, w: 150, r: Math.round((Math.random() - 0.5) * 10) }); save(); draw(); } } }, '+ Scrap'),
          h('button', { type: 'button', class: 'btn small', onclick: () => { D().items.push({ id: Q.uid(), k: 'tape', x: 40, y: body.scrollTop + 40, w: 90, r: Math.round((Math.random() - 0.5) * 40) }); save(); draw(); } }, '+ Tape'),
          h('span', { class: 'sep' }),
          ...(it ? [
            h('button', { type: 'button', class: 'btn small', 'aria-label': 'Rotate left', onclick: () => { it.r -= 6; save(); draw(); } }, '⟲'),
            h('button', { type: 'button', class: 'btn small', 'aria-label': 'Rotate right', onclick: () => { it.r += 6; save(); draw(); } }, '⟳'),
            h('button', { type: 'button', class: 'btn small', 'aria-label': 'Smaller', onclick: () => { it.w = Math.max(50, it.w - 20); save(); draw(); } }, '−'),
            h('button', { type: 'button', class: 'btn small', 'aria-label': 'Bigger', onclick: () => { it.w = Math.min(600, it.w + 20); save(); draw(); } }, '+'),
            h('button', { type: 'button', class: 'btn small', onclick: () => { D().items = D().items.filter(i => i !== it); D().items.push(it); save(); draw(); } }, 'To front'),
            h('button', { type: 'button', class: 'btn small danger', onclick: async () => { if (!(await Q.confirm('Remove this piece?', '', 'Remove'))) return; if (it.m) Q.media.remove(it.m); D().items = D().items.filter(i => i !== it); sel = null; save(); draw(); } }, 'Remove'),
          ] : [h('small', { class: 'sm-note' }, 'Tap a piece to edit. Drag to move.')]));
      }
      function draw() {
        board.replaceChildren(); bars();
        D().items.forEach((it, i) => {
          const el = h('div', { class: 'piece p-' + it.k + (sel === it ? ' sel' : ''), style: { left: it.x + 'px', top: it.y + 'px', width: it.w + 'px', transform: 'rotate(' + it.r + 'deg)', zIndex: i + 1 } });
          if (it.k === 'img') { const img = h('img', { alt: 'Collage photo', draggable: false }); Q.media.url(it.m).then(u => { if (u) img.src = u; }); el.append(img); }
          else if (it.k === 'scrap') el.append(h('p', {}, it.text));
          draggable(el, el, () => { sel = it; board.querySelectorAll('.sel').forEach(e => e.classList.remove('sel')); el.classList.add('sel'); el.style.zIndex = 999; }, (x, y) => { it.x = x; it.y = y; save(); draw(); });
          board.append(el);
        });
        if (!D().items.length) board.append(ui.empty('An empty board', 'Pin photos, paper scraps and tape. Make it yours.'));
      }
      root.append(bar, board); draw();
    },
  });

  /* ---------- Polaroid wall ---------- */
  Q.registerApp({
    id: 'polaroid', name: 'Polaroid wall', label: 'Polaroids', bg: '#8d7a5f',
    mount(body) {
      const root = h('div', { class: 'app a-polaroid' }); body.append(root);
      const D = () => doc('polaroids', { items: [] });
      const save = () => S.queue('polaroids');
      async function view(p) {
        const url = await Q.media.url(p.m);
        await Q.modal(close => {
          const cap = h('input', { class: 'field', placeholder: 'Write a caption', maxlength: 80, 'aria-label': 'Caption', value: p.cap || '', oninput: e => { p.cap = e.target.value; save(); } });
          return h('div', { class: 'card pol-view' }, url ? h('img', { src: url, alt: p.cap || 'Photo' }) : null, cap, h('small', { class: 'sm-note' }, Q.fmt.date(p.t)),
            h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn danger', onclick: async () => { if (!(await Q.confirm('Take this down?', 'The photo is deleted.', 'Delete'))) return; Q.media.remove(p.m); D().items = D().items.filter(i => i !== p); save(); close(1); } }, 'Delete'),
              h('button', { type: 'button', class: 'btn primary', onclick: () => close(1) }, 'Done')));
        });
        draw();
      }
      function draw() {
        const items = D().items;
        root.replaceChildren(ui.bar(h('b', { class: 'tb-title' }, 'Wall'), ui.grow(), h('button', { type: 'button', class: 'btn small primary', onclick: async () => {
          const files = await Q.pickFiles('image/*');
          for (const f of files) { try { const m = await Q.media.add(f); D().items.unshift({ id: Q.uid(), t: Date.now(), m, cap: '', r: Math.round((Math.random() - 0.5) * 9) }); } catch (e) { Q.toast(e.message); } }
          save(); draw();
        } }, '+ Add photos')),
        items.length ? h('div', { class: 'wall' }, ...items.map(p => {
          const img = h('img', { alt: p.cap || 'Photo', draggable: false }); Q.media.url(p.m).then(u => { if (u) img.src = u; });
          return h('button', { type: 'button', class: 'pol', style: { '--r': p.r + 'deg' }, onclick: () => view(p) }, h('span', { class: 'pol-clip' }), h('span', { class: 'pol-img' }, img), h('span', { class: 'pol-cap' }, p.cap || Q.fmt.short(p.t)));
        })) : ui.empty('Nothing on the wall', 'Add photos. Tap one to write a caption.'));
      }
      draw();
    },
  });

  /* ---------- Playlist shelf ---------- */
  Q.registerApp({
    id: 'playlist', name: 'Playlist shelf', label: 'Playlist', bg: '#3a2c20',
    mount(body) {
      const root = h('div', { class: 'app a-playlist' }); body.append(root);
      const D = () => doc('playlist', { items: [] });
      const player = h('audio', { controls: true, class: 'player', preload: 'none' });
      const now = h('div', { class: 'now' }, 'Nothing playing');
      async function add() {
        let media = null;
        const r = await Q.modal(close => {
          const t = h('input', { class: 'field', placeholder: 'Song title', maxlength: 80, 'aria-label': 'Song title' }), by = h('input', { class: 'field', placeholder: 'Artist', maxlength: 60, 'aria-label': 'Artist' });
          const url = h('input', { class: 'field', placeholder: 'Link (optional, https://…)', 'aria-label': 'Link' });
          const file = h('button', { type: 'button', class: 'btn small', onclick: async () => { const f = (await Q.pickFiles('audio/*', false))[0]; if (!f) return; try { media = await Q.media.add(f); file.textContent = 'Attached: ' + f.name.slice(0, 24); if (!t.value) t.value = f.name.replace(/\.[^.]+$/, ''); } catch (e) { Q.toast(e.message); } } }, '+ Attach your own audio');
          return h('div', { class: 'card' }, h('h2', {}, 'Add to the shelf'), t, by, url, h('div', { style: { marginTop: '12px' } }, file),
            h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn', onclick: () => { if (media) Q.media.remove(media); close(null); } }, 'Cancel'),
              h('button', { type: 'button', class: 'btn primary', onclick: () => { const u = url.value.trim(); if (!t.value.trim()) { Q.toast('Add a title.'); return; } if (u && !/^https:\/\//i.test(u)) { Q.toast('Links must start with https://'); return; } close({ title: t.value.trim(), by: by.value.trim(), url: u, m: media }); } }, 'Add')));
        });
        if (!r) return; D().items.unshift({ id: Q.uid(), ...r }); S.queue('playlist'); draw();
      }
      async function play(s) { const u = await Q.media.url(s.m); if (!u) { Q.toast('That audio is missing.'); return; } player.src = u; player.play().catch(() => {}); now.textContent = 'Playing: ' + s.title; }
      function draw() {
        const items = D().items;
        root.replaceChildren(ui.bar(h('b', { class: 'tb-title' }, 'Songs to write to'), ui.grow(), h('button', { type: 'button', class: 'btn small primary', onclick: add }, '+ Add')), now, player,
          items.length ? h('div', { class: 'list' }, ...items.map(s => h('div', { class: 'li tape-li' }, h('div', { class: 'li-top' }, h('b', {}, s.title), s.by ? h('small', {}, s.by) : null),
            h('div', { class: 'row-end' }, s.m ? h('button', { type: 'button', class: 'btn small primary', onclick: () => play(s) }, 'Play') : null,
              s.url ? h('a', { class: 'btn small', href: s.url, target: '_blank', rel: 'noopener noreferrer' }, 'Open link') : null,
              h('button', { type: 'button', class: 'btn small danger', onclick: async () => { if (!(await Q.confirm('Remove this song?', '', 'Remove'))) return; if (s.m) Q.media.remove(s.m); D().items = D().items.filter(i => i !== s); S.queue('playlist'); draw(); } }, 'Remove'))))) : ui.empty('An empty shelf', 'Add songs by link, or attach your own audio file.'));
      }
      draw();
      return { destroy() { player.pause(); } };
    },
  });
})();

;
/* Calm and reflective apps: Mood weather, Calm (breathe, sounds, focus), On this day, Prompts, Settings. */
(function () {
  'use strict';
  const Q = window.Q, h = Q.h, S = Q.store, ui = Q.ui;
  const dl = (name, text, type) => { const a = h('a', { href: URL.createObjectURL(new Blob([text], { type })), download: name }); document.body.append(a); a.click(); a.remove(); };

  /* ---------- Mood weather ---------- */
  const SKY = { happy: 'Sunny', grateful: 'Golden light', calm: 'Soft clouds', tired: 'Fog', restless: 'Wind', sad: 'Rain' };
  function moodOf(day) {
    const log = (S.docs.moods || { log: {} }).log;
    if (log[day]) return log[day];
    const es = S.ids('diary-').map(k => S.docs[k]).filter(e => e && e.day === day && e.mood).sort((a, b) => b.t - a.t);
    return es.length ? es[0].mood : null;
  }
  Q.registerApp({
    id: 'weather', name: 'Mood weather', label: 'Weather', bg: '#7ea2b5',
    mount(body) {
      const root = h('div', { class: 'app a-weather' }); body.append(root);
      function draw() {
        const today = Q.dayKey(), m = moodOf(today);
        const days = Array.from({ length: 14 }, (_, i) => { const d = new Date(); d.setDate(d.getDate() - (13 - i)); return Q.dayKey(d); });
        const counts = {}; days.slice(-7).forEach(d => { const k = moodOf(d); if (k) counts[k] = (counts[k] || 0) + 1; });
        const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
        root.replaceChildren(
          h('div', { class: 'sky sky-' + (m || 'none') }, h('i', { class: 'fx fx1' }), h('i', { class: 'fx fx2' }), h('div', { class: 'sky-text' }, h('small', {}, 'Today'), h('b', {}, m ? SKY[m] : 'No weather yet'), h('span', {}, m ? 'You feel ' + m + '.' : 'Tell me how you feel.'))),
          h('p', { class: 'lead' }, 'How is it inside today?'),
          ui.chips(Q.MOODS.map(x => ({ id: x.id, c: x.c })), m, false, v => { const D = S.docs.moods || (S.docs.moods = { log: {} }); if (v) D.log[today] = v; else delete D.log[today]; S.queue('moods'); draw(); }),
          h('p', { class: 'lead' }, top ? 'This week: mostly ' + SKY[top[0]].toLowerCase() + '.' : 'Check in each day and a pattern will show up here.'),
          h('div', { class: 'week' }, ...days.map(d => { const k = moodOf(d); return h('div', { class: 'day', title: d + (k ? ': ' + k : '') }, h('i', { style: { '--c': k ? Q.MOODS.find(x => x.id === k).c : 'transparent' }, class: k ? 'on' : '' }), h('small', {}, d.slice(8))); })));
      }
      draw();
    },
  });

  /* ---------- Calm: breathe, sounds, focus ---------- */
  function engine() {
    let ctx = null, master = null; const live = {};
    const boot = () => { if (!ctx) { ctx = new (window.AudioContext || window.webkitAudioContext)(); master = ctx.createGain(); master.gain.value = 0.9; master.connect(ctx.destination); } if (ctx.state === 'suspended') ctx.resume(); return ctx; };
    const noise = (kind) => { const c = boot(), len = c.sampleRate * 4, b = c.createBuffer(1, len, c.sampleRate), d = b.getChannelData(0); let l = 0; for (let i = 0; i < len; i++) { const w = Math.random() * 2 - 1; if (kind === 'brown') { l = (l + 0.02 * w) / 1.02; d[i] = l * 3.5; } else d[i] = w; } const s = c.createBufferSource(); s.buffer = b; s.loop = true; return s; };
    const gainNode = v => { const g = boot().createGain(); g.gain.value = v; g.connect(master); return g; };
    const kinds = {
      rain() { const c = boot(), s = noise('white'), hp = c.createBiquadFilter(), lp = c.createBiquadFilter(), g = gainNode(0.35); hp.type = 'highpass'; hp.frequency.value = 900; lp.type = 'lowpass'; lp.frequency.value = 7500; s.connect(hp); hp.connect(lp); lp.connect(g); s.start(); return { g, stop() { s.stop(); } }; },
      wind() { const c = boot(), s = noise('brown'), bp = c.createBiquadFilter(), lfo = c.createOscillator(), lg = c.createGain(), g = gainNode(0.6); bp.type = 'bandpass'; bp.frequency.value = 500; bp.Q.value = 0.8; lfo.frequency.value = 0.07; lg.gain.value = 280; lfo.connect(lg); lg.connect(bp.frequency); s.connect(bp); bp.connect(g); s.start(); lfo.start(); return { g, stop() { s.stop(); lfo.stop(); } }; },
      hum() { const c = boot(), g = gainNode(0.16), lp = c.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 400; lp.connect(g); const os = [55, 110, 165].map((f, i) => { const o = c.createOscillator(), og = c.createGain(); o.frequency.value = f; og.gain.value = [1, 0.4, 0.15][i]; o.connect(og); og.connect(lp); o.start(); return o; }); return { g, stop() { os.forEach(o => o.stop()); } }; },
      fire() { const c = boot(), g = gainNode(0.7); const s = noise('brown'), lp = c.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 260; const base = c.createGain(); base.gain.value = 0.25; s.connect(lp); lp.connect(base); base.connect(g); s.start();
        const t = setInterval(() => { if (Math.random() < 0.5) return; const b = c.createBuffer(1, 900, c.sampleRate), d = b.getChannelData(0); for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * Math.exp(-i / 120); const n = c.createBufferSource(), f = c.createBiquadFilter(), ng = c.createGain(); f.type = 'highpass'; f.frequency.value = 1500; ng.gain.value = 0.3 + Math.random() * 0.6; n.buffer = b; n.connect(f); f.connect(ng); ng.connect(g); n.start(); }, 110); return { g, stop() { s.stop(); clearInterval(t); } }; },
      clock() { const c = boot(), g = gainNode(0.5); let k = 0; const t = setInterval(() => { const o = c.createOscillator(), og = c.createGain(); o.type = 'square'; o.frequency.value = k++ % 2 ? 1500 : 1200; og.gain.setValueAtTime(0.0001, c.currentTime); og.gain.exponentialRampToValueAtTime(0.25, c.currentTime + 0.002); og.gain.exponentialRampToValueAtTime(0.0001, c.currentTime + 0.04); o.connect(og); og.connect(g); o.start(); o.stop(c.currentTime + 0.05); }, 1000); return { g, stop() { clearInterval(t); } }; },
    };
    return {
      on: id => !!live[id],
      toggle(id, vol) { if (live[id]) { live[id].stop(); live[id].g.disconnect(); delete live[id]; return false; } live[id] = kinds[id](); live[id].g.gain.value = vol * (id === 'rain' ? 0.5 : 1); return true; },
      vol(id, v) { if (live[id]) live[id].g.gain.value = v * (id === 'rain' ? 0.5 : 1); },
      chime() { const c = boot(); [660, 880, 1320].forEach((f, i) => { const o = c.createOscillator(), g = c.createGain(); o.frequency.value = f; g.gain.setValueAtTime(0.0001, c.currentTime + i * 0.35); g.gain.exponentialRampToValueAtTime(0.3, c.currentTime + i * 0.35 + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, c.currentTime + i * 0.35 + 1.6); o.connect(g); g.connect(master); o.start(c.currentTime + i * 0.35); o.stop(c.currentTime + i * 0.35 + 1.7); }); },
      closeAll() { Object.keys(live).forEach(k => { live[k].stop(); delete live[k]; }); if (ctx) { ctx.close(); ctx = null; } },
    };
  }

  Q.registerApp({
    id: 'calm', name: 'Calm corner', label: 'Calm', bg: '#5b5a55',
    mount(body) {
      const root = h('div', { class: 'app a-calm' }); body.append(root);
      const eng = engine(); let tab = 'breathe', breathT = null, focusT = null, target = 0, secs = 25 * 60;
      const shade = () => Q.$('#shade');
      const tabsBar = () => ui.bar(...[['breathe', 'Breathe'], ['sounds', 'Sounds'], ['focus', 'Focus']].map(([id, n]) => h('button', { type: 'button', class: 'btn small' + (tab === id ? ' primary' : ''), onclick: () => { tab = id; draw(); } }, n)));

      function breathe() {
        const orb = h('div', { class: 'orb' }), label = h('div', { class: 'orb-label' }, 'Ready');
        const btn = h('button', { type: 'button', class: 'btn primary', onclick: () => {
          if (breathT) { clearTimeout(breathT); breathT = null; orb.style.transform = 'scale(.55)'; label.textContent = 'Ready'; btn.textContent = 'Begin'; return; }
          btn.textContent = 'Stop';
          const step = (n) => {
            const ph = [['Breathe in', 4, 1], ['Hold', 4, 1], ['Breathe out', 6, 0.55], ['Rest', 2, 0.55]][n % 4];
            label.textContent = ph[0]; orb.style.transitionDuration = (n % 2 === 1 ? 0.1 : ph[1]) + 's'; orb.style.transform = 'scale(' + ph[2] + ')';
            breathT = setTimeout(() => step(n + 1), ph[1] * 1000);
          }; step(0);
        } }, 'Begin');
        return h('div', { class: 'breathe' }, h('div', { class: 'orb-wrap' }, orb, label), btn);
      }
      function sounds() {
        const list = [['rain', 'Rain on the window'], ['wind', 'Soft wind'], ['hum', 'Room hum'], ['fire', 'Crackling fire'], ['clock', 'Ticking clock']];
        return h('div', { class: 'list' }, ...list.map(([id, n]) => {
          const vol = h('input', { type: 'range', min: 0.05, max: 1, step: 0.05, value: 0.6, 'aria-label': n + ' volume', oninput: e => eng.vol(id, +e.target.value) });
          const b = h('button', { type: 'button', class: 'btn small' + (eng.on(id) ? ' primary' : ''), onclick: () => { const on = eng.toggle(id, +vol.value); b.className = 'btn small' + (on ? ' primary' : ''); b.textContent = on ? 'On' : 'Off'; } }, eng.on(id) ? 'On' : 'Off');
          return h('div', { class: 'li snd' }, h('b', {}, n), vol, b);
        }), h('small', { class: 'sm-note' }, 'Sounds keep playing while this window is minimised. Close it to stop them.'));
      }
      function focus() {
        const clock = h('div', { class: 'clock' }), fmt = s => String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(Math.floor(s % 60)).padStart(2, '0');
        const tick = () => { const left = Math.max(0, Math.round((target - Date.now()) / 1000)); clock.textContent = fmt(left); if (left <= 0) { stop(true); } };
        function stop(done) { clearInterval(focusT); focusT = null; shade().style.opacity = ''; go.textContent = 'Start'; clock.textContent = fmt(secs); if (done) { eng.chime(); Q.toast('Time is up. Take a breath.'); } }
        const go = h('button', { type: 'button', class: 'btn primary', onclick: () => {
          if (focusT) { stop(false); return; }
          target = Date.now() + secs * 1000; shade().style.opacity = '0.8'; go.textContent = 'Stop'; focusT = setInterval(tick, 500); tick();
        } }, focusT ? 'Stop' : 'Start');
        clock.textContent = focusT ? '' : fmt(secs); if (focusT) tick();
        return h('div', { class: 'breathe' }, h('div', { class: 'chips' }, ...[15, 25, 45, 60].map(m => h('button', { type: 'button', class: 'chip' + (secs === m * 60 ? ' on' : ''), onclick: () => { if (focusT) return; secs = m * 60; draw(); } }, m + ' min'))), clock, go, h('small', { class: 'sm-note' }, 'The room dims while you focus.'));
      }
      function draw() { root.replaceChildren(tabsBar(), tab === 'breathe' ? breathe() : tab === 'sounds' ? sounds() : focus()); }
      draw();
      return { destroy() { clearTimeout(breathT); clearInterval(focusT); shade().style.opacity = ''; eng.closeAll(); } };
    },
  });

  /* ---------- On this day ---------- */
  Q.registerApp({
    id: 'onthisday', name: 'On this day', label: 'This day', bg: '#f1e8d3',
    mount(body) {
      const root = h('div', { class: 'app a-otd' }); body.append(root);
      const all = [];
      S.ids('diary-').forEach(k => all.push({ e: S.docs[k], app: 'diary', kind: 'Diary' }));
      S.ids('dream-').forEach(k => all.push({ e: S.docs[k], app: 'dreams', kind: 'Dream' }));
      const now = new Date(), today = Q.dayKey(now);
      const daysAgo = t => Math.round((new Date(today + 'T12:00') - new Date(Q.dayKey(t) + 'T12:00')) / 86400000);
      const groups = [
        ['Years ago today', all.filter(x => x.e && new Date(x.e.t).getMonth() === now.getMonth() && new Date(x.e.t).getDate() === now.getDate() && new Date(x.e.t).getFullYear() < now.getFullYear())],
        ['A week ago', all.filter(x => x.e && daysAgo(x.e.t) === 7)],
        ['A month ago', all.filter(x => x.e && Math.abs(daysAgo(x.e.t) - 30) <= 1)],
      ];
      const card = x => h('button', { type: 'button', class: 'li', onclick: () => Q.openApp(x.app, { id: x.e.id }) }, h('div', { class: 'li-top' }, h('b', {}, Q.fmt.date(x.e.t)), h('span', { class: 'pill' }, x.kind)), h('p', {}, (x.e.text || '').replace(/\s+/g, ' ').trim().slice(0, 160) || 'Empty page'));
      const shown = groups.filter(g => g[1].length);
      root.append(shown.length ? h('div', { class: 'list' }, ...shown.flatMap(([t, xs]) => [h('h3', { class: 'grp' }, t), ...xs.map(card)])) : ui.empty('Nothing from before yet', 'Old diary pages and dreams from this date will show up here as time passes.'));
    },
  });

  /* ---------- Prompts ---------- */
  const PROMPTS = [
    'What is something small that went right today?', 'Describe the room you are in as if you were leaving it forever.', 'What did you want to say today but did not?',
    'Write about a smell that takes you back.', 'What would the calmest version of you do tomorrow?', 'List five things you can see, and the thought each one starts.',
    'What are you carrying that you could set down tonight?', 'Describe a place where you felt completely safe.', 'Who do you miss, and what would you tell them?',
    'What did you used to love doing that you stopped?', 'Write a letter to yourself one year from now.', 'What is a fear that is smaller than it was before?',
    'Describe your perfect slow morning, hour by hour.', 'What sound makes you feel at home?', 'What are you proud of that nobody noticed?',
    'Write about a meal you will never forget.', 'What would you do with a day where nothing was expected of you?', 'What is a lie you tell yourself, kindly or unkindly?',
    'Describe the weather inside you right now.', 'What advice would you give your ten year old self?', 'Write the first line of a book you want to read.',
    'What do you want more of next month?', 'Name a moment this week you wish you could replay.', 'What does rest look like for you, honestly?',
    'Describe a stranger you saw today and invent their evening.', 'What is the kindest thing someone did for you lately?', 'What would you draw if no one would ever see it?',
    'What are you waiting for permission to do?', 'Write about something you found beautiful and almost missed.', 'Which small habit changed more than you expected?',
  ];
  Q.registerApp({
    id: 'prompts', name: 'Prompt cards', label: 'Prompts', bg: '#efe6cf',
    mount(body) {
      const root = h('div', { class: 'app a-prompts' }); body.append(root);
      const dayN = Math.floor(Date.now() / 86400000); let i = dayN % PROMPTS.length;
      function draw() {
        root.replaceChildren(h('div', { class: 'pcard' }, h('small', {}, 'Stuck? Try this'), h('p', {}, PROMPTS[i])),
          h('div', { class: 'row-end center' }, h('button', { type: 'button', class: 'btn', onclick: () => { let n; do { n = Math.floor(Math.random() * PROMPTS.length); } while (n === i); i = n; draw(); } }, 'Another one'),
            h('button', { type: 'button', class: 'btn primary', onclick: () => Q.openApp('diary', { prompt: PROMPTS[i] }) }, 'Write it in my diary')));
      }
      draw();
    },
  });

  /* ---------- Settings ---------- */
  Q.registerApp({
    id: 'settings', name: 'Settings', label: 'Settings', bg: '#d9c9a3',
    mount(body) {
      const root = h('div', { class: 'app a-settings' }); body.append(root);
      const sec = (t, ...k) => h('section', { class: 'sec' }, h('h3', {}, t), ...k);
      const row = (...k) => h('div', { class: 'row-end start' }, ...k);
      function draw() {
        const hasPin = Q.pin.enabled();
        root.replaceChildren(
          sec('Account', h('p', {}, 'Signed in as ', h('b', {}, Q.user.name), '. Your desk is private to this account.'),
            row(h('button', { type: 'button', class: 'btn small', onclick: Q.signOut }, 'Sign out'),
              h('button', { type: 'button', class: 'btn small', onclick: async () => {
                const r = await Q.modal(close => { const a = h('input', { class: 'field', type: 'password', placeholder: 'Current password', autocomplete: 'current-password' }), b = h('input', { class: 'field', type: 'password', placeholder: 'New password (6+ characters)', autocomplete: 'new-password' });
                  return h('div', { class: 'card' }, h('h2', {}, 'Change password'), a, b, h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn', onclick: () => close(null) }, 'Cancel'), h('button', { type: 'button', class: 'btn primary', onclick: () => close({ current: a.value, next: b.value }) }, 'Change'))); });
                if (!r) return; try { await Q.api('POST', '/api/password', r); Q.toast('Password changed.'); } catch (e) { Q.toast(e.message); }
              } }, 'Change password'))),
          sec('Lock this device', h('p', {}, hasPin ? 'A PIN hides the desk on this device when you leave and come back.' : 'Add a PIN so the desk hides when you leave this tab. It protects this device only. Your password protects the account.'),
            row(h('button', { type: 'button', class: 'btn small primary', onclick: async () => {
              const p = await Q.ask(hasPin ? 'New PIN' : 'Choose a PIN', { label: '4 to 8 digits.', type: 'password', ok: 'Set PIN' }); if (p === null) return;
              if (!/^\d{4,8}$/.test(p)) { Q.toast('Use 4 to 8 digits.'); return; } await Q.pin.set(p); Q.toast('PIN set.'); draw();
            } }, hasPin ? 'Change PIN' : 'Set a PIN'),
            hasPin ? h('button', { type: 'button', class: 'btn small', onclick: () => Q.lock() }, 'Lock now') : null,
            hasPin ? h('button', { type: 'button', class: 'btn small danger', onclick: async () => { if (await Q.confirm('Remove the PIN?', '', 'Remove')) { await Q.pin.set(null); draw(); } } }, 'Remove PIN') : null),
            hasPin ? h('label', { class: 'sm-note' }, 'Lock after being away for ', h('select', { class: 'sel', onchange: e => Q.pin.setMinutes(+e.target.value) }, ...[1, 5, 15, 60].map(m => h('option', { value: m, selected: Q.pin.minutes() === m }, m + (m === 1 ? ' minute' : ' minutes'))))) : null),
          sec('Back up your words', h('p', {}, 'Download everything you wrote (diary, books, dreams, letters, notes, and so on) as one file. Photos and audio are not included.'),
            row(h('button', { type: 'button', class: 'btn small', onclick: () => { dl('quiet-desk-backup.json', JSON.stringify(S.docs, null, 1), 'application/json'); Q.toast('Backup downloaded.'); } }, 'Download backup'))),
          sec('Danger zone', h('p', {}, 'Deleting your account removes your whole desk for good.'),
            row(h('button', { type: 'button', class: 'btn small danger', onclick: async () => {
              if (!(await Q.confirm('Delete your account?', 'Everything on your desk is erased. This cannot be undone.', 'Continue'))) return;
              const pw = await Q.ask('Confirm with your password', { type: 'password', ok: 'Delete everything' }); if (!pw) return;
              try { await Q.api('DELETE', '/api/account', { password: pw }); location.reload(); } catch (e) { Q.toast(e.message); }
            } }, 'Delete my account'))));
      }
      draw();
    },
  });
})();

;
/* Boot: sign-in check, build the desk objects, open apps. */
(function () {
  'use strict';
  const Q = window.Q;
  const ORDER = ['diary', 'book', 'sketch', 'notes', 'quotes', 'collage', 'polaroid', 'dreams', 'letters', 'weather', 'calm', 'playlist', 'onthisday', 'prompts', 'capsule', 'settings'];
  const G = {
    diary: '<path d="M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3z"/><path d="M9 9h6M9 13h5"/>',
    book: '<path d="M4 5c3-1 6-1 8 1 2-2 5-2 8-1v14c-3-1-6-1-8 1-2-2-5-2-8-1z"/><path d="M12 6v14"/>',
    sketch: '<path d="M4 20l3-1 11-11-2-2L5 17z"/><path d="M14 6l2 2"/>',
    notes: '<rect x="5" y="5" width="14" height="14" rx="1"/><path d="M8 10h8M8 14h5"/>',
    quotes: '<path d="M7 17c-2 0-3-1-3-3 0-3 2-5 4-6M16 17c-2 0-3-1-3-3 0-3 2-5 4-6"/>',
    collage: '<rect x="4" y="5" width="9" height="11"/><rect x="11" y="9" width="9" height="10"/>',
    polaroid: '<rect x="4" y="4" width="16" height="16"/><circle cx="12" cy="11" r="3"/>',
    dreams: '<path d="M18 14a7 7 0 1 1-8-9 6 6 0 0 0 8 9z"/>',
    letters: '<rect x="4" y="6" width="16" height="12" rx="1"/><path d="M4 7l8 6 8-6"/>',
    weather: '<path d="M7 17h10a4 4 0 0 0 0-8 5 5 0 0 0-9.500 1A3.500 3.500 0 0 0 7 17z"/>',
    calm: '<circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="7.500"/>',
    playlist: '<path d="M9 18V6l10-2v12"/><circle cx="7" cy="18" r="2"/><circle cx="17" cy="16" r="2"/>',
    onthisday: '<circle cx="12" cy="12" r="8"/><path d="M12 7v5l3 2"/>',
    prompts: '<path d="M12 4l2.200 5 5.300.5-4 3.600 1.300 5.200L12 15.600 7.200 18.300 8.500 13 4.500 9.500 9.800 9z"/>',
    capsule: '<rect x="6" y="11" width="12" height="8" rx="1"/><path d="M9 11V8a3 3 0 0 1 6 0v3"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M12 4v2M12 18v2M4 12h2M18 12h2M6.500 6.500 8 8M16 16l1.500 1.500M17.500 6.500 16 8M8 16l-1.500 1.500"/>',
  };

  function buildDock() {
    const list = Q.$('#tabList'); list.replaceChildren();
    const byId = Object.fromEntries(Q.apps.map(a => [a.id, a]));
    ORDER.filter(id => byId[id]).forEach(id => {
      const a = byId[id];
      list.append(Q.h('button', { type: 'button', class: 'dock-item', dataset: { app: id }, 'aria-label': a.name, onclick: () => Q.wm.toggle(a) }, Q.glyph(G[id]), Q.h('span', {}, a.label || a.name)));
    });
    Q.wm.refresh();
  }

  Q.openApp = function (id, arg) {
    const a = Q.apps.find(x => x.id === id); if (!a) return;
    Q.wm.open(a);
    const c = Q.wm.ctl(id); if (c && c.handle && arg !== undefined) c.handle(arg);
  };

  async function enter() {
    try { await Q.store.boot(); } catch (e) { Q.showAuth(e.message); return; }
    Q.$('#tabs').hidden = false; buildDock(); Q.scene.refresh(); Q.lock();
  }
  function leave() {
    Q.wm.closeAll(); Q.user = null; Q.$('#tabs').hidden = true; Q.$('#tabList').replaceChildren(); Q.$('#chev').hidden = true; document.body.classList.remove('has-win'); Q.scene.refresh();
  }

  Q.on('signedin', async () => { const m = await Q.api('GET', '/api/me'); Q.user = { name: m.name }; enter(); });
  Q.on('signedout', () => { if (!Q.user) return; leave(); Q.showAuth('Your session ended. Please sign in again.'); });
  Q.signOut = async () => { await Q.api('POST', '/api/logout').catch(() => {}); leave(); Q.showAuth(''); };

  (async function start() {
    Q.scene.start();
    try {
      const m = await Q.api('GET', '/api/me');
      if (m.name) { Q.user = { name: m.name }; enter(); } else Q.showAuth('');
    } catch { Q.showAuth('Could not reach the server. Check your connection.'); }
  })();
})();
