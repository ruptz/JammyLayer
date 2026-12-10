/* Now Playing overlay — client runtime.

   Responsibilities, in order of interest:
     - derive the accent colour from the album art (canvas, same-origin proxy)
     - drive the bloom layer, which is the same artwork scaled and blurred; the
       glass surface refracts it with backdrop-filter and bleed uses it as the
       card's background, so both get their colour from real light off the art
     - paint the tick ruler at a spacing set by the track's real duration
     - interpolate playback position between server polls so the playhead is
       smooth without the server hammering Spotify's API
*/

const stage = document.getElementById('stage');
const card = document.querySelector('.card');
const artEl = document.querySelector('.art');
const bloomEl = document.getElementById('bloom');
const artA = document.getElementById('artA');
const artB = document.getElementById('artB');
const titleClip = document.getElementById('titleClip');
const titleEl = document.getElementById('title');
const subtitleEl = document.getElementById('subtitle');
const scaleEl = document.getElementById('scale');
const rulerEl = document.getElementById('ruler');
const ticksEl = document.getElementById('ticks');
const ticksOnEl = document.getElementById('ticksOn');
const rulerClipEl = document.getElementById('rulerClip');
const headEl = document.getElementById('head');
const elapsedEl = document.getElementById('elapsed');
const totalEl = document.getElementById('total');

const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

// ------------------------------------------------------------------- parameters

/* The style comes from the app, live: the setup page saves it and every open
   overlay follows within a moment, so the OBS link never changes. A key in the
   URL still wins over the saved style. Links from before the style was saved
   carry every choice that way and keep looking as they did, and the setup
   page's monitor uses it to keep the card on screen while idle or paused. */

const search = new URLSearchParams(location.search);

const CHOICES = {
  layout: ['transport', 'strip', 'stack'],
  surface: ['glass', 'bare', 'bleed'],
  theme: ['ink', 'paper'],
  align: ['left', 'right'],
  idle: ['hide', 'show'],
  paused: ['dim', 'show', 'hide'],
  ticks: ['on', 'off'],
  art: ['on', 'off'],
};

let params = {};
let fixedAccent = null;

function resolveParams(saved) {
  const raw = (key) => String(search.get(key) ?? saved[key] ?? '').toLowerCase();
  const next = {};
  for (const [key, allowed] of Object.entries(CHOICES)) {
    next[key] = allowed.includes(raw(key)) ? raw(key) : allowed[0];
  }
  next.scale = clamp(Number.parseFloat(raw('scale')) || 1, 0.4, 4);
  next.width = Number.parseInt(raw('width'), 10);
  next.accent = raw('accent') || 'auto';
  return next;
}

function applyParams(saved) {
  params = resolveParams(saved);

  Object.assign(document.body.dataset, {
    layout: params.layout,
    surface: params.surface,
    theme: params.theme,
    align: params.align,
    art: params.art,
  });

  document.documentElement.style.setProperty('--scale', String(params.scale));
  if (Number.isFinite(params.width)) {
    document.body.style.setProperty('--w', `${clamp(params.width, 160, 1600)}px`);
  } else {
    document.body.style.removeProperty('--w');
  }

  fixedAccent = parseHex(params.accent);
  if (fixedAccent) document.body.style.setProperty('--accent', fixedAccent.join(' '));
  // The theme sets how light the art's colours are, so derive them again.
  applyColours(lastArt);
}

document.body.dataset.paused = 'false';

function parseHex(value) {
  const match = /^#?([\da-f]{3}|[\da-f]{6})$/i.exec(value.trim());
  if (!match) return null;
  let hex = match[1];
  if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('');
  return [0, 2, 4].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16));
}

// ------------------------------------------------------------- colour from art

function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const delta = max - min;
  if (delta === 0) return [0, 0, l];

  const s = l > 0.5 ? delta / (2 - max - min) : delta / (max + min);
  let h;
  if (max === r) h = (g - b) / delta + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / delta + 2;
  else h = (r - g) / delta + 4;
  return [h * 60, s, l];
}

function hslToRgb(h, s, l) {
  const hue = (((h % 360) + 360) % 360) / 360;
  if (s === 0) {
    const flat = Math.round(l * 255);
    return [flat, flat, flat];
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const channel = (t) => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return [channel(hue + 1 / 3), channel(hue), channel(hue - 1 / 3)].map((v) => Math.round(v * 255));
}

const HUE_BUCKETS = 24;

const ART_SIZE = 40;

/** The sleeve's pixels, small: 40×40 is plenty to find its colours. */
function artPixels(img) {
  const canvas = document.createElement('canvas');
  canvas.width = ART_SIZE;
  canvas.height = ART_SIZE;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, ART_SIZE, ART_SIZE);
  try {
    return ctx.getImageData(0, 0, ART_SIZE, ART_SIZE).data;
  } catch {
    return null; // Tainted canvas: art was not served through our proxy.
  }
}

/**
 * The sleeve's dominant hue, with its typical saturation, or null when it
 * is near-black, blown out or grey. Raw dominant colours are
 * usually muddy or too dark to read, so callers keep only the hue and pin
 * saturation and lightness to a band that suits where the colour is used.
 */
function dominantHue(data) {
  const buckets = Array.from({ length: HUE_BUCKETS }, () => ({ w: 0, x: 0, y: 0, s: 0 }));
  let counted = 0;

  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 200) continue;
    const [h, s, l] = rgbToHsl(data[i], data[i + 1], data[i + 2]);
    if (l < 0.12 || l > 0.93 || s < 0.18) continue; // near-black, blown out, or grey

    const weight = s * (1 - Math.abs(l - 0.5) * 0.8);
    const bucket = buckets[Math.min(HUE_BUCKETS - 1, Math.floor(h / (360 / HUE_BUCKETS)))];
    const radians = (h * Math.PI) / 180;
    bucket.w += weight;
    bucket.x += Math.cos(radians) * weight;
    bucket.y += Math.sin(radians) * weight;
    bucket.s += s * weight;
    counted += 1;
  }

  if (counted < 24) return null; // Monochrome sleeve — keep the theme fallback.

  // Score each bucket with its neighbours: one hue cluster often straddles a
  // bucket edge, which would otherwise split its weight and lose to noise.
  let best = -1;
  let bestScore = 0;
  for (let i = 0; i < HUE_BUCKETS; i += 1) {
    const score = buckets[i].w
      + buckets[(i + 1) % HUE_BUCKETS].w * 0.6
      + buckets[(i - 1 + HUE_BUCKETS) % HUE_BUCKETS].w * 0.6;
    if (score > bestScore) {
      bestScore = score;
      best = i;
    }
  }
  if (best < 0) return null;

  let x = 0;
  let y = 0;
  let weight = 0;
  let saturationSum = 0;
  for (const offset of [-1, 0, 1]) {
    const bucket = buckets[(best + offset + HUE_BUCKETS) % HUE_BUCKETS];
    x += bucket.x;
    y += bucket.y;
    weight += bucket.w;
    saturationSum += bucket.s;
  }
  if (weight <= 0) return null;

  return {
    hue: (Math.atan2(y / weight, x / weight) * 180) / Math.PI,
    saturation: saturationSum / weight,
  };
}

/**
 * How much to brighten or dim the diffused sleeve on glass and bleed, from
 * how bright the sleeve is on average. White type has to read over a mostly
 * white cover diffused into the pane, and dark type over a black one on
 * paper, so a bright sleeve settles darker on ink and a dark one lifts on
 * paper. Everything in between is left close to as it is.
 */
function diffuseLevel(data, paper) {
  let sum = 0;
  let count = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 200) continue;
    sum += (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) / 255;
    count += 1;
  }
  const mean = count ? sum / count : 0.5;
  return paper ? clamp(0.62 / Math.max(mean, 0.05), 1, 2.2) : clamp(0.44 / Math.max(mean, 0.05), 0.45, 1);
}

/**
 * What the card takes from the sleeve, beyond the sleeve itself:
 *   accent   one legible colour for the playhead and ticks
 *   deep     a near-black (on paper, near-white) of the sleeve's main hue, for
 *            the scrims and halos that hold the type up. Neutral ink over a
 *            coloured sleeve is what turned it to grey mud.
 *   diffuse  see diffuseLevel
 * Accent and deep are null for a sleeve with no colour to speak of, which
 * keeps the theme's own colours.
 */
function coloursFromArt(img, theme) {
  const data = artPixels(img);
  if (!data) return null;
  const paper = theme === 'paper';
  const whole = dominantHue(data);
  return {
    accent: whole && hslToRgb(whole.hue, clamp(whole.saturation * 1.12, 0.5, 0.92), paper ? 0.38 : 0.63),
    deep: whole && hslToRgb(whole.hue, clamp(whole.saturation, 0.35, 0.6), paper ? 0.94 : 0.1),
    diffuse: diffuseLevel(data, paper),
  };
}

let lastArt = null; // the decoded sleeve, so a theme change can re-derive its colours

const COLOUR_VARS = { accent: '--accent', deep: '--deep', diffuse: '--diffuse' };

function applyColours(img) {
  lastArt = img;
  const colours = img ? coloursFromArt(img, params.theme) : null;
  for (const [key, name] of Object.entries(COLOUR_VARS)) {
    if (key === 'accent' && fixedAccent) continue;
    const value = colours?.[key];
    if (value == null) document.body.style.removeProperty(name);
    else document.body.style.setProperty(name, Array.isArray(value) ? value.join(' ') : value.toFixed(3));
  }
}

// ------------------------------------------------------------------- tick ruler

const SVG_NS = 'http://www.w3.org/2000/svg';

// Candidate spacings in seconds; the first one that keeps ticks at least
// MIN_TICK_GAP apart *and* under MAX_TICKS total wins. The large steps at the
// end are what stop an hour-long DJ set collapsing into an aliased smear.
const TICK_STEPS = [5, 10, 15, 30, 60, 120, 300, 600, 900];
const MIN_TICK_GAP = 7;
const MAX_TICKS = 120;

// Marks are 2px wide, not 1px: a 1px mark drops to a hairline (or vanishes)
// whenever the SVG's own origin lands on a half device-pixel, which is what read
// as "split and cut off". 2px + crispEdges always resolves to a solid bar.
const TICK_W = 2;

// One <rect> per mark. x is pre-rounded to a whole pixel by the caller, so with
// shape-rendering:crispEdges every tick is identical end to end.
function buildTicks(group, marks) {
  const frag = document.createDocumentFragment();
  for (const m of marks) {
    const rect = document.createElementNS(SVG_NS, 'rect');
    rect.setAttribute('x', m.x);
    rect.setAttribute('y', m.y);
    rect.setAttribute('width', m.w);
    rect.setAttribute('height', m.h);
    frag.appendChild(rect);
  }
  group.textContent = '';
  group.appendChild(frag);
}

function paintScale(durationMs) {
  const width = scaleEl.clientWidth;
  const height = scaleEl.clientHeight;
  if (!width || !height) return;

  let marks;
  if (params.ticks === 'off' || !durationMs) {
    // A plain hairline along the bottom edge.
    marks = [{ x: 0, y: height - 2, w: width, h: 2 }];
  } else {
    const step = TICK_STEPS.find(
      (s) =>
        (width * s * 1000) / durationMs >= MIN_TICK_GAP &&
        durationMs / (s * 1000) <= MAX_TICKS,
    ) ?? TICK_STEPS[TICK_STEPS.length - 1];

    const minorH = Math.max(4, Math.round(height * 0.55));
    const majorH = Math.max(minorH + 2, height);
    // Capped so a mis-reported multi-hour duration can't spray the DOM.
    const count = Math.min(MAX_TICKS, Math.floor(durationMs / (step * 1000)));

    marks = [];
    for (let i = 0; i <= count; i += 1) {
      // Round to a whole pixel here, once, so spacing is even end to end and
      // the last mark lands cleanly inside the rail instead of half off it.
      const x = Math.min(width - TICK_W, Math.round((width * i * step * 1000) / durationMs));
      const h = i % 4 === 0 ? majorH : minorH;
      marks.push({ x, y: height - h, w: TICK_W, h });
    }
  }

  buildTicks(ticksEl, marks);
  buildTicks(ticksOnEl, marks);
  updateProgress();
}

// -------------------------------------------------------------------- title fit

function fitTitle() {
  titleEl.classList.remove('is-marquee');
  titleClip.classList.remove('is-masked');
  titleEl.style.removeProperty('--shift');

  const overflow = titleEl.offsetWidth - titleClip.clientWidth;
  if (overflow <= 2) return;

  titleClip.classList.add('is-masked');
  if (reduceMotion.matches) return;

  titleEl.style.setProperty('--shift', `${-(overflow + 6)}px`);
  titleEl.style.setProperty('--marquee-dur', `${clamp(9 + overflow / 16, 9, 30).toFixed(1)}s`);
  titleEl.classList.add('is-marquee');
}

// ------------------------------------------------------------------------ clock

let state = null;
let clockSkew = 0; // local clock minus server clock
let clockTimer = null;
let lastSecond = -1;

function formatTime(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
    : `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function updateProgress() {
  const item = state?.item;
  if (!item) return;

  // Between polls the position is extrapolated from the server's own clock, so
  // a slow LAN or a skewed client clock cannot drag the playhead off.
  const drift = state.playing ? Math.max(0, Date.now() - clockSkew - state.fetchedAt) : 0;
  const elapsed = Math.min(item.durationMs || 0, state.progressMs + drift);
  const ratio = item.durationMs ? clamp(elapsed / item.durationMs, 0, 1) : 0;

  const width = scaleEl.clientWidth;
  // The clip rect reveals the accent ruler up to the playhead. Rounded so the
  // reveal edge sits on a pixel; the tick it crosses stays crisp, so it reads
  // as a wipe rather than the shimmer a clipped gradient gave.
  rulerClipEl.setAttribute('width', Math.round(ratio * width));
  headEl.style.setProperty('--head', `${clamp(ratio * width, 0, Math.max(0, width - 2))}px`);

  const second = Math.floor(elapsed / 1000);
  if (second !== lastSecond) {
    lastSecond = second;
    elapsedEl.textContent = formatTime(elapsed);
  }
}

// The playhead crosses the ruler at roughly one pixel per second, so 250ms is
// already finer than the display can show — and it keeps CPU off the encoder.
function startClock() {
  updateProgress();
  if (!clockTimer) clockTimer = setInterval(updateProgress, 250);
}

function stopClock() {
  clearInterval(clockTimer);
  clockTimer = null;
  updateProgress();
}

// ----------------------------------------------------------------------- render

let frontLayer = artA;

function setArt(url) {
  if (!url) {
    applyColours(null);
    artEl.classList.add('is-empty');
    artA.classList.remove('is-front');
    artB.classList.remove('is-front');
    bloomEl.classList.remove('is-lit');
    return;
  }

  // Spotify art goes through our proxy so the canvas stays readable; the demo
  // sleeves are already local data URLs.
  const proxied = url.startsWith('data:') ? url : `/art?u=${encodeURIComponent(url)}`;
  const back = frontLayer === artA ? artB : artA;

  // Decode before swapping so the crossfade never shows an empty frame.
  const loader = new Image();
  loader.addEventListener('load', () => {
    back.src = proxied;
    artEl.classList.remove('is-empty');
    back.classList.add('is-front');
    frontLayer.classList.remove('is-front');
    frontLayer = back;

    // Same decoded image, so the bloom never lags a track behind the sleeve.
    bloomEl.style.backgroundImage = `url("${proxied}")`;
    bloomEl.classList.add('is-lit');

    applyColours(loader);
  });
  loader.addEventListener('error', () => {
    artEl.classList.add('is-empty');
    bloomEl.classList.remove('is-lit');
  });
  loader.src = proxied;
}

function replayEnter() {
  card.classList.remove('is-enter');
  void card.offsetWidth; // force a reflow so the animation restarts
  card.classList.add('is-enter');
}

function renderTrack(item) {
  titleEl.textContent = item.title || 'Unknown track';
  subtitleEl.textContent = item.subtitle || item.context || '';
  totalEl.textContent = formatTime(item.durationMs || 0);
  lastSecond = -1;

  setArt(item.artUrl);
  paintScale(item.durationMs);
  fitTitle();
  replayEnter();
}

function renderEmpty() {
  titleEl.textContent = 'Nothing playing';
  subtitleEl.textContent = '';
  elapsedEl.textContent = '0:00';
  totalEl.textContent = '0:00';
  setArt(null);
  paintScale(0);
  rulerClipEl.setAttribute('width', 0);
  headEl.style.setProperty('--head', '0px');
  fitTitle();
}

let renderedId = null;

function apply(next) {
  clockSkew = Date.now() - next.serverTime;
  state = next;

  const item = next.item;
  document.body.dataset.paused = String(Boolean(item) && !next.playing);

  const hidden = !item || (!next.playing && params.paused === 'hide');
  if (hidden) {
    if (!item && params.idle === 'show') {
      if (renderedId !== null) renderEmpty();
      stage.dataset.state = 'empty';
    } else {
      stage.dataset.state = 'idle';
    }
    // Clearing this replays the entrance when the card comes back.
    renderedId = null;
    stopClock();
    return;
  }

  if (item.id !== renderedId) {
    renderedId = item.id;
    renderTrack(item);
  }

  stage.dataset.state = 'live';
  if (next.playing) startClock();
  else stopClock();
}

// ---------------------------------------------------------------------- transport

function listen() {
  if (!window.EventSource) {
    const poll = async () => {
      try {
        const res = await fetch('/api/now-playing', { cache: 'no-store' });
        if (res.ok) apply(await res.json());
      } catch {
        /* keep the last frame on screen and try again on the next tick */
      }
    };
    poll();
    setInterval(poll, 3000);
    return;
  }

  // EventSource reconnects on its own using the server's `retry` hint, which is
  // what keeps the overlay alive across container restarts mid-stream.
  const source = new EventSource('/events');
  source.addEventListener('message', (event) => {
    try {
      apply(JSON.parse(event.data));
    } catch {
      /* ignore a malformed frame rather than tearing down the stream */
    }
  });
}

// ------------------------------------------------------------------------ style

/** A new style from the app: restyle in place, then redraw what depends on size. */
function restyle(saved) {
  applyParams(saved);
  // Hiding while idle or paused may have changed, so run the last frame again.
  if (state) apply(state);
  requestAnimationFrame(() => {
    paintScale(state?.item?.durationMs ?? 0);
    fitTitle();
    updateProgress();
    // The setup page's monitor measures the card again after each change.
    if (window.parent !== window) window.parent.postMessage({ jammy: 'styled' }, location.origin);
  });
}

/**
 * Follow the saved style. The first one arrives before anything is drawn, so
 * the card never shows in the default style for a moment first. If the app
 * can't be reached at all the defaults (and the URL) are used.
 */
function followStyle(ready) {
  let started = false;
  const first = () => {
    if (started) return;
    started = true;
    ready();
  };
  const take = (saved) => {
    restyle(saved && typeof saved === 'object' ? saved : {});
    first();
  };
  setTimeout(() => {
    if (!started) take({});
  }, 1500);

  if (!window.EventSource) {
    let last = '';
    const poll = async () => {
      try {
        const res = await fetch('/api/style', { cache: 'no-store' });
        const text = res.ok ? await res.text() : '{}';
        if (text !== last) {
          last = text;
          take(JSON.parse(text));
        }
      } catch {
        /* keep the current style */
      }
    };
    poll();
    setInterval(poll, 3000);
    return;
  }

  const source = new EventSource('/style/events');
  source.addEventListener('message', (event) => {
    try {
      take(JSON.parse(event.data));
    } catch {
      /* ignore a malformed frame */
    }
  });
}

// -------------------------------------------------------------------- demo mode

/* ?demo=1 drives the overlay from invented tracks instead of the server. The
   setup page uses it so the preview shows a card whether or not anything is
   playing, and it doubles as a way to check legibility over real footage. */

function demoSleeve(hueA, hueB) {
  const size = 300;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  const gradient = ctx.createLinearGradient(0, 0, size, size);
  gradient.addColorStop(0, `hsl(${hueA}, 74%, 48%)`);
  gradient.addColorStop(1, `hsl(${hueB}, 62%, 20%)`);
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, size, size);

  ctx.fillStyle = 'rgba(0, 0, 0, 0.26)';
  for (let i = 0; i < 5; i += 1) ctx.fillRect(0, 168 + i * 24, size, 9);
  return canvas.toDataURL('image/png');
}

const DEMO_TRACKS = [
  {
    id: 'demo-1',
    title: 'Signal Path',
    subtitle: 'Nightshift Radio',
    context: 'Long Wave',
    durationMs: 224_000,
    offset: 71_000,
    hue: [196, 232],
  },
  {
    id: 'demo-2',
    title: 'A Title Long Enough To Show The Marquee Panning',
    subtitle: 'The Demo Orchestra',
    context: 'Preview Sessions',
    durationMs: 402_000,
    offset: 15_000,
    hue: [26, 348],
  },
];

function startDemo() {
  for (const track of DEMO_TRACKS) track.art = demoSleeve(track.hue[0], track.hue[1]);

  let index = 0;
  let started = Date.now();

  const push = () => {
    const track = DEMO_TRACKS[index];
    const now = Date.now();
    apply({
      playing: true,
      progressMs: (track.offset + (now - started)) % track.durationMs,
      device: 'Preview',
      item: {
        id: track.id,
        type: 'track',
        title: track.title,
        subtitle: track.subtitle,
        context: track.context,
        durationMs: track.durationMs,
        artUrl: track.art,
        explicit: false,
      },
      fetchedAt: now,
      serverTime: now,
      configured: true,
      connected: true,
      authError: null,
      error: null,
    });
  };

  push();
  setInterval(push, 1000);
  setInterval(() => {
    index = (index + 1) % DEMO_TRACKS.length;
    started = Date.now();
    push();
  }, 11_000);
}

let resizeFrame = null;
new ResizeObserver(() => {
  cancelAnimationFrame(resizeFrame);
  resizeFrame = requestAnimationFrame(() => {
    paintScale(state?.item?.durationMs ?? 0);
    fitTitle();
    updateProgress();
  });
}).observe(scaleEl);

reduceMotion.addEventListener('change', fitTitle);

applyParams({});
followStyle(() => {
  if (search.get('demo')) startDemo();
  else listen();
});
