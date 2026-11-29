'use strict';
// Orbis - neural file explorer + launcher (full screen or windowed; EXIT closes it completely).
// One search box: every query is matched on names AND on meaning (descriptive search on the
// Intel NPU, semantic\orbis_sem.py). Whichever fits better leads; the other follows below it.
// The map is a flat plexus of your folders that folds into a turning globe when idle; names appear only along lit
// paths and under the mouse. Recently changed folders glow; idle, the map drifts on its own.
// Rust commands: status, base_graph, search, describe, describe_warm, reindex_docs, details,
//   open_item, reveal_item, vscode_item, rebuild, apps_search, apps_top, launch_app, sys_stats,
//   set_kiosk, set_theme, quit_app, system_profile, install_engine, update_settings, start_saver, exit_saver
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const num = n => Number(n).toLocaleString('en-US');
const itemsN = n => num(n) + (Number(n) === 1 ? ' item' : ' items');
const fmt = b => b == null ? '—' : b >= 1e12 ? (b / 1e12).toFixed(2) + ' TB' : b >= 1e9 ? (b / 1e9).toFixed(b >= 1e11 ? 0 : 1) + ' GB'
  : b >= 1e6 ? (b / 1e6).toFixed(1) + ' MB' : b >= 1e3 ? (b / 1e3).toFixed(0) + ' KB' : b + ' B';
// one formatter, made once (toLocaleString builds a new one on every call: slow across a page of results)
const dayFmt = new Intl.DateTimeFormat('en-GB', { year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const day = s => s ? dayFmt.format(new Date(s * 1000)) : '—';
const K = { FILE: 0, DIR: 1, LINK: 2, DRIVE: 3, ROOT: 4, TOOL: 5 };
const NONE = 4294967295;
const KIND_LABEL = { 0: 'File', 1: 'Folder', 2: 'Link / junction', 3: 'Drive', 4: 'This PC', 5: 'Tooling folder (contents not indexed)' };
const extOf = (name, kind) => kind === K.FILE ? (name.includes('.') ? name.split('.').pop().toUpperCase().slice(0, 4) : 'FILE')
  : kind === K.LINK ? 'LINK' : kind === K.DRIVE ? 'DRV' : kind === K.TOOL ? 'PKG' : 'DIR';
const initials = name => (name.replace(/[^\p{L}\p{N} ]/gu, ' ').trim().split(/\s+/).slice(0, 2).map(w => [...w][0]).join('') || '?').toUpperCase();
const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
const hash = (i, s) => { const x = Math.sin(i * 12.9898 + s * 78.233) * 43758.5453; return x - Math.floor(x); };

// ---------------------------------------------------------------- themes
// THEMES lives in themes.js (the second screen uses it too)
let themeKey = 'ice', theme = THEMES.ice, sprites = null, tints = {};
const rgbOf = hex => { const v = parseInt(hex.slice(1), 16); return `${v >> 16},${v >> 8 & 255},${v & 255}`; };
// rotate a colour's hue (and give grey themes a little colour) - the file-type shades
function hueShift(hex, deg) {
  let [r, g, b] = rgbOf(hex).split(',').map(v => v / 255);
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn;
  let h = 0, s = d ? d / (1 - Math.abs(2 * l - 1)) : 0;
  if (d) h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h = (h * 60 + deg + 360) % 360; s = Math.max(s, .35);
  const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs((h / 60) % 2 - 1)), m = l - c / 2;
  [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return '#' + [r, g, b].map(v => Math.round((v + m) * 255).toString(16).padStart(2, '0')).join('');
}
const TYPE_SHIFT = { doc: 0, code: 60, media: -70, archive: 140, app: 200, other: 0 };
const TYPE_EXT = {
  doc: 'pdf doc docx xls xlsx xlsm csv ppt pptx txt md rtf odt ods odp epub',
  code: 'js mjs ts tsx jsx py rs go java c h cpp hpp cs php rb swift kt html htm css scss json xml yml yaml toml sql sh ps1 bat cmd ipynb vue dart lua',
  media: 'jpg jpeg png gif webp bmp svg psd ai heic tif tiff mp4 mkv mov avi webm mp3 wav flac m4a ogg',
  archive: 'zip rar 7z tar gz bz2 xz iso bak',
  app: 'exe msi apk appx msix dll lnk',
};
const EXT_TYPE = {};
for (const [t, list] of Object.entries(TYPE_EXT)) list.split(' ').forEach(e => EXT_TYPE[e] = t);
const typeOf = (name, kind) => kind !== undefined && kind !== K.FILE && kind !== K.LINK ? 'other' : EXT_TYPE[(name.split('.').pop() || '').toLowerCase()] || 'other';
const tintOf = h => tints[typeOf(h.name, h.kind)] || theme.acc;
function glowSprite(rgb) {
  const c = document.createElement('canvas'); c.width = c.height = 64; const g = c.getContext('2d');
  const gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  gr.addColorStop(0, `rgba(${rgb},.9)`); gr.addColorStop(.25, `rgba(${rgb},.45)`); gr.addColorStop(1, `rgba(${rgb},0)`);
  g.fillStyle = gr; g.fillRect(0, 0, 64, 64); return c;
}
function applyTheme(key, save) {
  themeKey = THEMES[key] ? key : 'ice'; theme = THEMES[themeKey];
  const st = document.documentElement.style;
  for (const v of ['bg', 'bg2', 'grid', 'acc', 'lit', 'ink', 'dim', 'panel', 'line', 'heat']) st.setProperty('--' + v, theme[v]);
  document.documentElement.classList.toggle('light', !!theme.light);
  tints = Object.fromEntries(Object.entries(TYPE_SHIFT).map(([t, d]) => [t, d ? hueShift(theme.acc, d) : theme.acc]));
  sprites = { acc: glowSprite(rgbOf(theme.acc)), lit: glowSprite(rgbOf(theme.lit)), heat: glowSprite(rgbOf(theme.heat)),
    type: Object.fromEntries(Object.entries(tints).map(([t, c]) => [t, glowSprite(rgbOf(c))])) };
  litVer++; renderSwatches(); drawBackdrop();
  if (typeof ensureIcons === 'function' && dockApps.length) ensureIcons([...dockApps, ...apps]).then(() => { renderDock(); if (hasQuery()) renderResults(); });
  if (st && save) invoke('set_theme', { theme: themeKey }).catch(() => {});
  window.__TAURI__.event.emit('orbis-theme', themeKey).catch(() => {});   // the other screens follow
  if (typeof renderResults === 'function' && hasQuery()) renderResults();
}
function renderSwatches() {
  $('swatches').innerHTML = Object.entries(THEMES).map(([k, t]) =>
    `<button type="button" class="sw" data-theme="${k}" aria-pressed="${k === themeKey}" title="${esc(t.label)}"><i style="background:radial-gradient(circle at 50% 50%,${t.acc} 0 34%,${t.bg} 36%)"></i>${esc(t.label)}</button>`).join('');
}
$('swatches').addEventListener('click', e => { const b = e.target.closest('[data-theme]'); if (b) applyTheme(b.dataset.theme, true); });

// ---------------------------------------------------------------- graph store
// Every folder has two places. Flat (dx, dy): the 2D map you work with - results always show here.
// Globe (gx, gy, gz): nested shells around the core that the map folds into when you leave it idle;
// each shell turns against its neighbours. cam.fold (0 = flat, 1 = globe) blends between the two.
const G = new Map();
let ROOT = null, webFlat = [], webGlobe = [];
const RADII = [0, 170, 360, 560, 740, 900, 1040, 1170, 1290, 1400];
const R = d => d < RADII.length ? RADII[d] : RADII[RADII.length - 1] + (d - RADII.length + 1) * 110;
const SHELL = [0, 120, 270, 390, 480, 540], HN = 512;
const shellR = d => d < SHELL.length ? SHELL[d] : 540 + 60 * (1 - Math.exp(-(d - 5) / 3));
let globeR = 560;                    // the outer shell actually used (far-side dimming)
function diskPos(n) {
  let r = R(n.depth), a = n.ang;
  if (n.depth >= 2) { r += (hash(n.id, 1) - .5) * (R(n.depth) - R(n.depth - 1)) * .8; a += (hash(n.id, 2) - .5) * .05; }
  return [Math.cos(a) * r, Math.sin(a) * r];
}
// Hilbert curve: position along the curve -> cell of a square; contiguous runs stay compact patches
function d2xy(n, d) {
  let x = 0, y = 0;
  for (let s = 1, t = d; s < n; s *= 2, t >>= 2) {
    const rx = (t >> 1) & 1, ry = (t ^ rx) & 1;
    if (!ry) { if (rx) { x = s - 1 - x; y = s - 1 - y; } const k = x; x = y; y = k; }
    x += s * rx; y += s * ry;
  }
  return [x, y];
}
// a folder's slice of the tree (its angle) -> a Hilbert cell -> a point on an equal-area sphere,
// so every folder's subfolders form one patch around it, on the shell for its depth
function globePos(n) {
  if (n.depth === 0) return [0, 0, 0];
  const t = Math.min(.999999, Math.max(0, (n.ang + Math.PI) / (Math.PI * 2)));
  const [hx, hy] = d2xy(HN, Math.floor(t * HN * HN));
  let u = (hx + .5) / HN, v = (hy + .5) / HN;
  if (n.depth >= 2) { u += (hash(n.id, 3) - .5) * .02; v += (hash(n.id, 4) - .5) * .02; }
  v = Math.min(.985, Math.max(.015, v));
  const y = 2 * v - 1, ring = Math.sqrt(1 - y * y), lon = u * Math.PI * 2;
  const r = shellR(n.depth) * (n.depth >= 2 ? 1 + (hash(n.id, 1) - .5) * .12 : 1);
  return [ring * Math.cos(lon) * r, y * r, ring * Math.sin(lon) * r];
}
function addNode(g, base) {
  let n = G.get(g.id);
  if (n) { if (base) n.base = true; return n; }
  n = { ...g, base: !!base, px: 0, py: 0, pk: 1, pz: 0 };
  const [dx, dy] = diskPos(n), [gx, gy, gz] = globePos(n);
  Object.assign(n, { dx, dy, gx, gy, gz, x: dx, y: dy });      // x/y: the flat map (fitting, panning)
  G.set(g.id, n);
  return n;
}
const radius = n => { const f = Math.hypot(n.dx, n.dy); return f + (Math.hypot(n.gx, n.gy, n.gz) - f) * cam.fold; };
function dropExtras(keep) {
  const k = new Set(); keep.forEach(h => h.chain.forEach(n => k.add(n)));
  for (const [id, n] of G) if (!n.base && !k.has(n)) G.delete(id);
}
const parentOf = n => n.parent === NONE ? null : G.get(n.parent);
function chainOf(n) { const a = []; let c = n; while (c) { a.unshift(c); c = parentOf(c); } return a; }
function pathOf(chain) {
  const c = chain.filter(x => x.kind !== K.ROOT);
  if (!c.length) return 'This PC';
  return c[0].name + '\\' + c.slice(1).map(x => x.name).join('\\');
}
// nearest neighbours: flat ones for the 2D map; on the globe only within the same shell, so each
// shell stays a rigid web while the shells turn against each other
function knn(nodes, pos, C, sameShell, n1, n2) {
  const cell = new Map(), key = (x, y, z) => (x * 4001 + y) * 4001 + z, P = new Map(nodes.map(n => [n, pos(n)]));
  const cellOf = p => [Math.floor(p[0] / C), Math.floor(p[1] / C), Math.floor(p[2] / C)];
  for (const n of nodes) { const c = cellOf(P.get(n)), k = key(...c); let l = cell.get(k); if (!l) cell.set(k, l = []); l.push(n); }
  const seen = new Set(), out = [];
  for (const n of nodes) {
    const p = P.get(n), [cx, cy, cz] = cellOf(p), near = [];
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (let l = -1; l <= 1; l++) {
      const list = cell.get(key(cx + i, cy + j, cz + l)); if (!list) continue;
      for (const m of list) {
        if (m === n || (sameShell && m.depth !== n.depth)) continue;
        const q = P.get(m), d = Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]); if (d < C) near.push([d, m]);
      }
    }
    near.sort((a, b) => a[0] - b[0]);
    for (const [d, m] of near.slice(0, 3)) {
      const k = n.id < m.id ? n.id * 4294967296 + m.id : m.id * 4294967296 + n.id;
      if (seen.has(k)) continue; seen.add(k); out.push([n, m, d < n1 ? 2 : d < n2 ? 1 : 0]);
    }
  }
  return out;
}
function buildWeb() {
  const nodes = [...G.values()].filter(n => n.base && n.kind !== K.ROOT);
  webFlat = knn(nodes, n => [n.dx, n.dy, 0], 130, false, 42, 85);
  webGlobe = knn(nodes, n => [n.gx, n.gy, n.gz], 120, true, 34, 70);
  globeR = Math.max(200, ...nodes.map(n => Math.hypot(n.gx, n.gy, n.gz))) * 1.06;
}
// folders with recent changes glow warm: under a day strong, a week medium, a month faint.
// Program Files and friends change with every update, so they never count.
const SYSTEM_TOP = /^(program files( \(x86\))?|programdata|windows|\$recycle\.bin|system volume information|wsl|docker|msocache|intel|amd|nvidia|perflogs|recovery)$/i;
let hot = [];
function computeHeat() {
  const now = Date.now() / 1000;
  hot = [];
  for (const n of G.values()) {
    if (!n.base || n.depth < 2 || !n.recent || n.recent > now + 86400) continue;
    let top = n; while (top && top.depth > 2) top = parentOf(top);
    if (top && SYSTEM_TOP.test(top.name)) continue;
    const age = now - n.recent;
    const h = age < 86400 ? 1 : age < 7 * 86400 ? .55 : age < 30 * 86400 ? .25 : 0;
    if (h) hot.push({ n, h, ph: hash(n.id, 9) * 6.28 });
  }
  hot.sort((a, b) => b.h - a.h || b.n.recent - a.n.recent);
  hot = hot.slice(0, 20);   // a hint of where you've been working, not a rash over the globe
}
const ago = t => { const s = Date.now() / 1000 - t; return s < 3600 ? `${Math.max(1, Math.round(s / 60))} MIN AGO` : s < 86400 ? `${Math.round(s / 3600)} H AGO` : s < 86400 * 60 ? `${Math.round(s / 86400)} DAYS AGO` : day(t).toUpperCase(); };

// ---------------------------------------------------------------- canvas, camera, projection
const fx = $('fx'), g = fx.getContext('2d');
let W = 0, H = 0, DPR = 1, litVer = 0;
const view = { x: 0, y: 0, s: .5, to: null };
// the idle globe (radians): fold blends flat -> globe, spin turns the shells against each other,
// yaw turns the whole globe, pitch nods it. FOCAL: perspective distance in world units.
const cam = { fold: 0, spin: 0, yaw: 0, pitch: .3 }, FOCAL = 2600;
let C = null;
// shell d turns by yaw + spin, alternating direction from shell to shell, deeper ones a little faster
const shellYaw = d => cam.yaw + cam.spin * (d % 2 ? 1 : -1) * (.6 + .25 * d);
const persp = z => FOCAL / Math.max(FOCAL * .25, FOCAL - z);
function camFrame() { C = { cp: Math.cos(cam.pitch), sp: Math.sin(cam.pitch), f: cam.fold, ox: -view.x * view.s, oy: -view.y * view.s }; }
// a node -> screen. Flat: just the 2D view. Folding: blend toward its turned, tilted globe position,
// with perspective about the core. (The WebGL shader does exactly the same.)
function project(n) {
  let x = n.dx, y = n.dy, z = 0;
  if (C.f > 0) {
    const a = shellYaw(Math.min(n.depth, 7)), ca = Math.cos(a), sa = Math.sin(a);
    const gx = n.gx * ca + n.gz * sa, gz0 = -n.gx * sa + n.gz * ca;
    const gy = n.gy * C.cp - gz0 * C.sp, gz = n.gy * C.sp + gz0 * C.cp;
    x += (gx - x) * C.f; y += (gy - y) * C.f; z = gz * C.f;
  }
  const k = persp(z), s = view.s;
  n.px = W / 2 + (x * k - view.x) * s; n.py = H / 2 + (y * k - view.y) * s; n.pk = k; n.pz = z;
}
// on the globe the far side is dimmer; on the flat map everything is 1
const facing = n => 1 - C.f * .7 * (1 - Math.max(0, Math.min(1, n.pz / globeR * .5 + .5)));
// the core always faces you
function corePlane() { g.setTransform(DPR, 0, 0, DPR, (W / 2 + C.ox) * DPR, (H / 2 + C.oy) * DPR); }
const flat = () => g.setTransform(DPR, 0, 0, DPR, 0, 0);
function region() {
  const res = !$('results').hidden;
  return { l: W > 1050 ? 210 : 20, r: W - (res ? 394 : 30), t: 74, b: H - 54 };
}
function fitTo(pts, pad = 40) {
  if (!pts.length) return;
  const xs = pts.map(p => p.x), ys = pts.map(p => p.y);
  const minx = Math.min(...xs), maxx = Math.max(...xs), miny = Math.min(...ys), maxy = Math.max(...ys);
  const r = region(); const rw = Math.max(200, r.r - r.l - pad * 2), rh = Math.max(200, r.b - r.t - pad * 2);
  const s = Math.min(1.5, Math.max(.08, Math.min(rw / Math.max(1, maxx - minx), rh / Math.max(1, maxy - miny))));
  const cx = (r.l + r.r) / 2, cy = (r.t + r.b) / 2;
  view.to = { x: (minx + maxx) / 2 - (cx - W / 2) / s, y: (miny + maxy) / 2 - (cy - H / 2) / s, s };
}
const fitAll = () => fitTo([...G.values()].filter(n => n.base && n.depth <= 3));
// the globe fills nearly the whole height, in the middle of the screen (a little smaller as the
// screen saver, to leave the clock and the gauges their own columns)
function globeView() {
  const side = saverOn ? Math.max(300, Math.min(480, W * .25)) : 210, cy = H / 2 + (saverOn ? 0 : 10);
  const s = Math.min(1.6, Math.min(W - 2 * side, H - (saverOn ? 70 : 30)) / (2 * globeR * .92));
  return { x: 0, y: -(cy - H / 2) / s, s };   // x 0: the core sits in the middle of the screen
}
function fitGlobe() { view.to = globeView(); }
function resize() {
  DPR = Math.min(1.5, devicePixelRatio || 1); W = innerWidth; H = innerHeight;
  fx.width = Math.round(W * DPR); fx.height = Math.round(H * DPR);
  // the web of lines is drawn at normal (CSS) resolution and scaled up by the screen: 2.25x fewer pixels
  // (and anti-aliasing samples) for the GPU each frame; the core, glows and labels stay sharp on fx
  glc.width = Math.round(W * GL_DPR); glc.height = Math.round(H * GL_DPR);
  drawBackdrop(); refreshSpan();
}
// the backdrop: a starfield thickest along a diagonal band, with soft nebula clouds in the theme's
// colours. Drawn once per theme and screen size, so it costs nothing per frame.
const bgc = $('bg');
function drawBackdrop() {
  if (!sprites || !W) return;
  drawSky(bgc, theme, W, H, undefined, skySpan);   // sky.js
}
// full screen, this screen shows its part of one sky over every screen (the other screens draw the rest);
// asked again once a size change has settled
let skySpan = null, spanT = null;
function refreshSpan() {
  clearTimeout(spanT);
  spanT = setTimeout(async () => {
    let s = null; try { s = await invoke('sky_span'); } catch { /* an older build */ }
    if (JSON.stringify(s) !== JSON.stringify(skySpan)) { skySpan = s; drawBackdrop(); }
  }, 400);
}
addEventListener('resize', () => { resize(); if (drift.on) fitGlobe(); else if (!searching() && !sel) fitAll(); else refit(); });

// ---------------------------------------------------------------- search state
const LINES = 6;                 // how many results get a lit path at once
// measured on this PC's 24.7k documents: real matches score .86-.89, nonsense queries top out near .82
const SEM_MIN = .83;             // meaning matches below this cosine score are noise
const pct = s => Math.round(Math.max(0, Math.min(1, (s - .80) / (.88 - .80))) * 100);
let nameHits = [], semHits = [], apps = [], total = 0, nameMs = 0, semMs = 0;
const setting = (k, d) => (st && st.settings && st.settings[k] !== undefined ? st.settings[k] : d);
// lite: no glows or landmarks - chosen in settings, or forced when the PC has no WebGL
const lite = () => setting('visuals', 'full') === 'lite' || !GLP || !caps.full;
let lead = 'name', semOn = false, semState = 'off', semLastUse = 0, moreSecond = false, saverOn = false;
let sel = null, selInfo = null, hl = null, hover = null, cursor = 0, rows = [];
let seq = 0, deb, semDeb;
const hasQuery = () => !!$('q').value.trim();

// ---------------------------------------------------------------- the smart search box
//   = 1250*12                                   a calculator
//   > restart                                   a fixed list of Windows commands
//   type:pdf  changed:week  in:Projects  big:500mb  filters, alone or with words
let pq = { mode: 'search', text: '', filters: null, chips: [] };
const searching = () => hasQuery() && pq.mode === 'search';
const TYPE_GROUPS = {
  image: 'jpg jpeg png gif webp bmp svg heic tif tiff psd', photo: 'jpg jpeg png heic webp', video: 'mp4 mkv mov avi webm wmv',
  audio: 'mp3 wav flac m4a ogg aac', doc: TYPE_EXT.doc, docs: TYPE_EXT.doc, code: TYPE_EXT.code, archive: TYPE_EXT.archive, app: 'exe msi apk appx msix',
};
function parseQuery(raw) {
  const t = raw.trim();
  if (t.startsWith('=')) return { mode: 'calc', text: t.slice(1).trim(), filters: null, chips: [] };
  const al = parseAlarm(t);
  if (al) return { mode: 'alarm', alarm: al, text: t, filters: null, chips: [] };
  if (t.startsWith('>')) return { mode: 'cmd', text: t.slice(1).trim().toLowerCase(), filters: null, chips: [] };
  const f = { exts: [], folders_only: false, since: 0, within: '', min_size: 0 }, words = [], chips = [];
  for (const w of t.split(/\s+/).filter(Boolean)) {
    const m = /^(type|changed|in|big):(.*)$/i.exec(w);
    if (!m) { words.push(w); continue; }
    const k = m[1].toLowerCase(), v = m[2].toLowerCase();
    if (k === 'type' && v) {
      if (/^(folder|folders|dir)$/.test(v)) f.folders_only = true;
      else f.exts.push(...(TYPE_GROUPS[v] || v).split(/[ ,]+/).filter(Boolean).map(x => x.replace(/^\./, '')));
      chips.push('type ' + v);
    } else if (k === 'changed') {
      const now = Date.now() / 1000, D = 86400, sod = new Date(); sod.setHours(0, 0, 0, 0);
      const n = /^(\d+)([hdwmy])$/.exec(v), unit = { h: 3600, d: D, w: 7 * D, m: 30 * D, y: 365 * D };
      f.since = Math.floor(v === 'today' ? sod / 1000 : v === 'yesterday' ? sod / 1000 - D : v === 'month' ? now - 30 * D
        : v === 'year' ? now - 365 * D : n ? now - n[1] * unit[n[2]] : now - 7 * D);
      chips.push('changed ' + (v || 'week'));
    } else if (k === 'in' && v) { f.within = v; chips.push('in ' + v); }
    else if (k === 'big') {
      const n = /^(\d+(?:\.\d+)?)(kb|mb|gb)?$/.exec(v);
      f.min_size = n ? Math.round(n[1] * { kb: 1e3, mb: 1e6, gb: 1e9 }[n[2] || 'mb']) : 1e8;
      chips.push('over ' + fmt(f.min_size));
    }
  }
  const any = f.exts.length || f.folders_only || f.since || f.within || f.min_size;
  return { mode: 'search', text: words.join(' '), filters: any ? f : null, chips };
}
// meaning results follow the same filters, checked on what each result carries
function semPasses(h, f) {
  if (!f) return true;
  const ext = (h.name.split('.').pop() || '').toLowerCase();
  return !f.folders_only && (!f.exts.length || f.exts.includes(ext)) && (!f.since || h.mtime >= f.since)
    && (!f.min_size || h.size >= f.min_size) && (!f.within || (h.path || '').toLowerCase().includes(f.within));
}
// a small, safe calculator: + - * / ^ %, brackets, sqrt sin cos tan (degrees) log ln abs round, pi, e
function calc(expr) {
  const src = expr.replace(/\s+/g, '').replace(/×/g, '*').replace(/÷/g, '/').replace(/,/g, '').toLowerCase();
  let i = 0;
  const eat = c => src[i] === c ? (i++, true) : false, rad = x => x * Math.PI / 180;
  const FN = { sqrt: Math.sqrt, sin: x => Math.sin(rad(x)), cos: x => Math.cos(rad(x)), tan: x => Math.tan(rad(x)), log: Math.log10, ln: Math.log, abs: Math.abs, round: Math.round };
  const atom = () => {
    if (eat('(')) { const v = sum(); if (!eat(')')) throw 0; return v; }
    if (eat('-')) return -atom();
    if (eat('+')) return atom();
    const w = /^[a-z]+/.exec(src.slice(i));
    if (w) {
      i += w[0].length;
      if (w[0] === 'pi') return Math.PI;
      if (w[0] === 'e') return Math.E;
      if (!FN[w[0]] || !eat('(')) throw 0;
      const v = sum(); if (!eat(')')) throw 0; return FN[w[0]](v);
    }
    const m = /^(\d+\.?\d*|\.\d+)/.exec(src.slice(i)); if (!m) throw 0;
    i += m[0].length; return parseFloat(m[0]);
  };
  const power = () => { let v = atom(); while (eat('%')) v /= 100; if (eat('^')) v = Math.pow(v, power()); return v; };
  const prod = () => { let v = power(); for (;;) { if (eat('*')) v *= power(); else if (eat('/')) v /= power(); else return v; } };
  const sum = () => { let v = prod(); for (;;) { if (eat('+')) v += prod(); else if (eat('-')) v -= prod(); else return v; } };
  const v = sum(); if (i !== src.length || !isFinite(v)) throw 0; return v;
}
const calcText = v => Math.abs(v) >= 1e15 || (v && Math.abs(v) < 1e-6) ? v.toExponential(6) : (+v.toPrecision(12)).toLocaleString('en-US', { maximumFractionDigits: 10 });
// "> command": the same fixed list Rust accepts, plus theme switching
const COMMANDS = [
  ['explorer', 'Orbis Explorer'], ['timers', 'Timers & alarms'], ['settings', 'Settings'], ['wifi', 'Wi-Fi'], ['bluetooth', 'Bluetooth'], ['display', 'Display'], ['sound', 'Sound'],
  ['updates', 'Windows Update'], ['apps', 'Installed apps'], ['storage', 'Storage'], ['power', 'Power & sleep'],
  ['taskmgr', 'Task Manager'], ['control', 'Control Panel'], ['terminal', 'Terminal'], ['recycle', 'Recycle Bin'],
  ['downloads', 'Downloads'], ['documents', 'Documents'], ['reindex', 'Re-scan drives'], ['reclaim', 'Reclaim space'], ['lock', 'Lock with Orbis'],
  ['sleep', 'Sleep', 1], ['restart', 'Restart', 1], ['shutdown', 'Shut down', 1], ['signout', 'Sign out', 1],
  ...Object.keys(THEMES).map(k => ['theme ' + k, 'Theme: ' + THEMES[k].label]),
].map(([key, label, confirm]) => ({ key, label, confirm: !!confirm }));
let wsCmds = [];   // "> ws <name>" opens a workspace (rebuilt from the saved ones)
async function loadWsCmds() {
  try { const o = await invoke('workspaces'); wsCmds = [{ key: 'workspaces', label: 'Workspaces…', confirm: false }, ...o.saved.map(w => ({ key: 'ws ' + w.name.toLowerCase(), label: 'Workspace: ' + w.name, confirm: false, ws: w.name }))]; } catch { /* none yet */ }
}
function matchCommands(t) {
  const ALL = [...wsCmds, ...COMMANDS];
  if (!t) return ALL;
  return ALL.map(c => { const l = c.label.toLowerCase(); return { c, s: c.key.startsWith(t) || l.startsWith(t) ? 2 : c.key.includes(t) || l.includes(t) ? 1 : 0 }; })
    .filter(x => x.s).sort((a, b) => b.s - a.s).map(x => x.c);
}
let armed = null;   // a command waiting for its second Enter (sleep, restart, shut down, sign out)
async function runCmd(c) {
  if (c.key === 'reclaim') { openReclaim(); return true; }
  if (c.key === 'explorer') { invoke('explorer_open', { path: '' }).catch(e => toast(String(e))); return true; }
  if (c.key === 'timers') { openTimers(true); return true; }
  if (c.key === 'workspaces') { openWs(); return true; }
  if (c.ws) { try { const n = await invoke('open_workspace', { name: c.ws }); toast(`Opened ${c.ws} · ${n} item${n === 1 ? '' : 's'}`); } catch (e) { toast(String(e)); } return true; }
  if (c.key.startsWith('theme ')) { applyTheme(c.key.slice(6), true); toast(c.label); return true; }
  if (c.confirm && armed !== c.key) { armed = c.key; renderResults(); return false; }
  armed = null;
  try { await invoke('run_command', { name: c.key }); toast(c.label); } catch (e) { toast(String(e)); }
  return true;
}
// Enter (or a click on an app, command or sum) does the thing, then the search clears and the globe returns
async function actOn(h) {
  if (h.calc != null) copyCalc(h.calc);
  else if (h.alarm) { if (!await setAlarm(h.alarm)) return; }
  else if (h.cmd) { if (!await runCmd(h.cmd)) return; }
  else if (h.app) launch(h.app);
  else act('open_item', h);
  resetAll();
}
function copyCalc(v) { navigator.clipboard.writeText(String(+v.toPrecision(12))).then(() => toast('Copied ' + calcText(v))); }
function runQuery(raw) {
  pq = parseQuery(raw); armed = null;
  if (pq.mode !== 'search' || (!pq.text && !pq.filters)) {          // calculator, commands, or a filter still being typed
    seq++; clearTimeout(semDeb);
    nameHits = []; semHits = []; apps = []; total = 0; sel = null; selHit = null; selInfo = null; hl = null; cursor = 0;
    dropExtras([]); decideLead(); renderAll(); litVer++;
    return;
  }
  runSearch(pq.text, pq.filters);
}

function makeNameHit(h) {
  const chain = h.chain.map(g => addNode(g, false)), node = chain[chain.length - 1];
  return { src: 'name', node, chain, name: node.name, kind: h.kind, size: h.size, mtime: h.mtime, tooling: h.tooling, noisy: h.noisy, folder: chain.length > 1 ? chain[chain.length - 2] : null };
}
// the same folder or file in several places (agent worktrees, backups, copies) becomes one result
// with its other places tucked under it: same name, same kind, same size (files) or item count (folders)
function collapseDupes(list) {
  const seen = new Map(), out = [];
  for (const h of list) {
    const isFile = h.kind === K.FILE || h.kind === K.LINK;
    const key = h.name.toLowerCase() + '|' + h.kind + '|' + (isFile ? h.size : h.node.count), first = seen.get(key);
    if (first) first.dupes.push(h); else { h.dupes = []; seen.set(key, h); out.push(h); }
  }
  return out;
}
// a path you can read at a glance: where it starts (drive, project) and where it ends
// a file inside an archive is <archive>|<path inside>: its name is its own, and its place reads
// "Folder › Archive.zip › Inside"
const inArc = p => !!p && p.includes('|');
const fileName = p => p.split(/[\\/|]/).pop();
function placeOf(p) {
  if (!inArc(p)) return p.slice(0, p.lastIndexOf('\\'));
  const [a, inner] = p.split('|');
  return [a, ...inner.split('/').slice(0, -1)].join(' › ');
}
const showPath = p => inArc(p) ? p.replace('|', ' › ').replace(/\//g, ' › ') : p;
function shortPlace(p) {
  if (!inArc(p)) return shortPath(placeOf(p));
  const [a, inner] = p.split('|'), dirs = inner.split('/').slice(0, -1);
  return [shortPath(a), ...(dirs.length > 2 ? ['…', dirs[dirs.length - 1]] : dirs)].join(' › ');
}
function shortPath(p) {
  const parts = p.split('\\').filter(Boolean);
  return (parts.length <= 4 ? parts : [...parts.slice(0, 3), '…', parts[parts.length - 1]]).join(' › ');
}
// another place of the same item: show where its path leaves the main one's (e.g. the worktree folder)
function diffPath(p, ref) {
  const a = p.split('\\').filter(Boolean), b = ref.split('\\').filter(Boolean);
  let i = 0; while (i < a.length && i < b.length && a[i].toLowerCase() === b[i].toLowerCase()) i++;
  if (i >= a.length) return shortPath(p);
  const mid = a.slice(Math.max(1, i - 1), i + 2), endAt = Math.max(1, i - 1) + mid.length;
  return [a[0], i > 2 ? '…' : null, ...mid, endAt < a.length - 1 ? '…' : null, endAt < a.length ? a[a.length - 1] : null].filter(Boolean).join(' › ');
}
let openDupes = new Set(), openFolders = new Set(), arcs = null, arcsOpen = false, photos = null;
function makeSemHit(h) {
  const chain = h.chain.map(g => addNode(g, false)), node = chain.length ? chain[chain.length - 1] : null;
  return { src: 'sem', node, chain, name: node ? node.name : fileName(h.path), path: h.path, kind: K.FILE, size: h.size, mtime: h.mtime, score: h.score, pct: pct(h.score), snip: h.snip, noisy: h.noisy, folder: chain.length > 1 ? chain[chain.length - 2] : null };
}
// lit lines: name results take turns across folders so one busy folder cannot use them all
function numberName() {
  const fid = h => h.folder ? h.folder.id : -1, order = [];
  nameHits.forEach(h => { if (!order.includes(fid(h))) order.push(fid(h)); });
  nameHits.sort((x, y) => order.indexOf(fid(x)) - order.indexOf(fid(y)));
  const groups = order.map(f => nameHits.filter(h => fid(h) === f));
  nameHits.forEach(h => h.k = 99);
  let k = 0;
  for (let r = 0; k < LINES && groups.some(g => g[r]); r++) for (const g of groups) { if (k >= LINES) break; if (g[r]) g[r].k = k++; }
}
function numberSem() { let k = 0; semHits.forEach(h => h.k = h.node && k < LINES ? k++ : 99); }

// names lead when the words actually appear in names; a sentence that matches no name is a description
function decideLead() {
  const words = pq.text.split(/\s+/).filter(Boolean).length;
  if (!semHits.length) lead = 'name';
  else if (!nameHits.length) lead = 'sem';
  else lead = words >= 4 && semHits[0].pct >= 50 ? 'sem' : 'name';
  const tag = $('mode');
  tag.hidden = !searching() || (!nameHits.length && !semHits.length);
  tag.textContent = lead === 'sem' ? 'BY MEANING' : 'BY NAME';
}
const leadList = () => lead === 'sem' ? semHits : nameHits;
const secondList = () => lead === 'sem' ? nameHits : semHits;

// a serial number, an invoice number, a code: something with digits, or "quoted words" - looked for
// exactly inside documents too (search by meaning can't match a number)
const exactWanted = q => setting('fulltext', true) && (/"[^"]{2,}"/.test(q) || q.split(/\s+/).some(w => /\d/.test(w) && w.replace(/[^\p{L}\p{N}]/gu, '').length >= 4));
const codeOnly = q => q.split(/\s+/).filter(Boolean).every(w => /\d/.test(w) || /^".*"$/.test(w));
let exact = null;
async function runSearch(q, filters = null) {
  const my = ++seq;
  let r, a;
  let ex = null, ar = [], ph = [];
  const who = q && !filters ? peopleQuery(q) : null;
  try { [r, a, ex, ar, ph] = await Promise.all([invoke('search', { q, limit: 300, filters }), q && !filters ? invoke('apps_search', { q }) : Promise.resolve([]),
    q && exactWanted(q) ? invoke('exact_search', { q, limit: 60 }).catch(() => null) : null,
    q && !filters ? invoke('archive_search', { q, limit: 60 }).catch(() => []) : [],
    who ? photoSets(who).catch(() => []) : []]); }
  catch (e) { toast(String(e)); return; }
  if (my !== seq) return;                       // a newer keystroke already won
  exact = ex && ex.hits.length ? { ...ex, q, hits: ex.hits.map(h => ({ ...h, kind: K.FILE, exact: true })) } : null;
  arcs = ar && ar.length ? { q, hits: ar.map(h => ({ ...h, src: 'arc', kind: K.FILE })) } : null; arcsOpen = false;
  photos = who && (ph.length || who.unknown.length) ? { q, who, sets: ph.map(s => ({ people: s.people, hits: s.hits.map(p => ({ src: 'photo', path: p.path, name: fileName(p.path), kind: K.FILE, size: p.size, mtime: p.mtime })) })) } : null;
  dropExtras(semHits);
  apps = a; total = r.total; nameMs = r.ms;
  if (apps.length) ensureIcons(apps).then(() => { if (my === seq) renderResults(); });
  nameHits = collapseDupes(r.hits.map(makeNameHit)); numberName();
  openDupes = new Set(); openFolders = new Set();
  sel = null; selInfo = null; hl = null; cursor = 0; moreSecond = false;
  decideLead(); renderAll(); showLit();
  clearTimeout(semDeb);
  // a number has no meaning to match, and nor does a person's name (their photos are the answer)
  if (semOn && q.trim().length >= 3 && !codeOnly(q) && !who) semDeb = setTimeout(() => runDescribe(q, my, filters), 260);
}
async function runDescribe(q, my, filters = null) {
  setSem('busy');
  let r;
  try { r = await invoke('describe', { q, k: 30 }); }
  catch (e) { setSem('off'); if (my === seq) toast(String(e)); return; }
  semLastUse = Date.now(); setSem('ready');
  if (my !== seq) return;
  semMs = r.ms;
  dropExtras(nameHits);
  // the same file saved in several places (WeChat keeps copies) shows once, with a copy count;
  // identical content gives an identical score, so name + score finds the copies
  const seen = new Map();
  semHits = [];
  const ranked = r.hits.filter(x => x.score >= SEM_MIN).map(makeSemHit).filter(h => semPasses(h, filters)).sort((a, b) => (b.score - (b.noisy ? .02 : 0)) - (a.score - (a.noisy ? .02 : 0)));
  for (const h of ranked) {
    const k = h.name.toLowerCase() + '|' + h.score.toFixed(4), first = seen.get(k);
    if (first) first.copies++; else { h.copies = 0; seen.set(k, h); semHits.push(h); }
  }
  numberSem();
  if (isQuestion(q) && semHits.length) askDocs(q, my); else ans = null;
  const before = lead; decideLead();
  renderAll();
  if (before !== lead || lead === 'sem') showLit();
}
// Ask your documents: when the search reads like a question, the best documents are read in full and
// the passage that answers it is shown on top, the question's words highlighted.
let ans = null, ansSeq = 0;
const isQuestion = q => /[?\u061f]\s*$/.test(q) || /^(what|when|where|who|which|how|why|is|are|does|do|can|ما|ماذا|متى|أين|اين|من|كم|كيف|لماذا|هل)\s/i.test(q.trim());
async function askDocs(q, my) {
  const top = semHits.filter(h => h.path).slice(0, 2).map(h => h.path);
  if (!top.length) return;
  ans = { q, busy: true, list: [] }; renderResults();
  let r; try { r = await invoke('answer', { q, paths: top }); } catch (e) { ans = null; renderResults(); return; }
  if (my !== seq) return;
  ans = { q, busy: false, list: r }; renderResults();
}
function markWords(text, q) {
  const words = q.toLowerCase().split(/[\s,.?\u061f]+/).filter(w => w.length > 2 && !/^(what|when|where|which|does|the|and|for|with|from|that|this|ما|متى|كيف|هل)$/.test(w));
  let h = esc(text);
  for (const w of words) h = h.replace(new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), m => `<mark>${m}</mark>`);
  return h;
}
function answerCard() {
  if (!ans || pq.text !== ans.q) return '';
  if (ans.busy) return '<div class="ans"><i>ANSWER</i><p class="dim">Reading the best documents…</p></div>';
  const a = ans.list[0]; if (!a) return '';
  return `<div class="ans" data-ans="0"><i>ANSWER · ${pct(a.score)}% match</i><p dir="auto">${markWords(a.passage, ans.q)}</p>
    <small dir="auto">${esc(a.path.split('\\').pop())} · <a href="#" data-ansopen="0">open</a> · <a href="#" data-ansshow="0">show in folder</a></small></div>`;
}
$('rlist').addEventListener('click', e => {
  const o = e.target.closest('[data-ansopen],[data-ansshow]'); if (!o || !ans) return;
  e.preventDefault(); e.stopPropagation();
  const a = ans.list[0]; act(o.dataset.ansopen != null ? 'open_item' : 'reveal_item', { path: a.path });
}, true);
function warmSem() {
  if (!semOn || semState !== 'off') return;
  setSem('busy');
  invoke('describe_warm').then(() => { semLastUse = Date.now(); setSem('ready'); }).catch(() => setSem('off'));
}
function setSem(s) { semState = s; renderNpu(); }

function litHits() {
  if (sel) return [selHit || { node: sel, chain: chainOf(sel), name: sel.name }];
  if (hl && hl.node) return [hl];
  return leadList().filter(h => h.node && h.k < LINES).sort((a, b) => a.k - b.k);
}
let selHit = null;
function showLit() { litVer++; const l = litHits(); if (l.length) fitTo(l.flatMap(h => h.chain), 40, l.map(h => h.node)); else if (!hasQuery()) fitAll(); }
function refit() { const l = litHits(); if (l.length) fitTo(l.flatMap(h => h.chain), 40, l.map(h => h.node)); }
function select(h) {
  selHit = h; sel = h.node; selInfo = null; litVer++;
  renderAll();                                   // first: the panel decides how much map is free
  if (sel) { const c = chainOf(sel); fitTo(c.length > 2 ? c.slice(1) : c, 40, [sel]); loadDetails(sel); }
}
function unselect() { sel = null; selHit = null; selInfo = null; litVer++; renderAll(); refit(); }
async function loadDetails(n) {
  try { const d = await invoke('details', { id: n.id }); if (sel === n) { selInfo = d; renderDetail(); } }
  catch (e) { toast(String(e)); }
}
function resetAll() {
  if (qlOn) closeQuick();
  clearTimeout(deb); clearTimeout(semDeb); seq++; $('q').value = ''; $('clr').hidden = true;
  nameHits = []; semHits = []; apps = []; total = 0; sel = null; selHit = null; selInfo = null; hl = null; cursor = 0;
  dropExtras([]); decideLead(); renderAll(); litVer++; fitAll();
}
const target = h => h.node ? { id: h.node.id } : { path: h.path };
async function act(cmd, h) {
  // folders open in Orbis Explorer, and FOLDER shows a file there, selected (a file inside an archive: Windows)
  const path = h.node ? pathOf(chainOf(h.node)) : h.path, dir = h.node && (h.node.kind === K.DIR || h.node.kind === K.DRIVE);
  try {
    if (path && !inArc(path) && cmd === 'open_item' && dir) { await invoke('explorer_open', { path }); return; }
    if (path && !inArc(path) && cmd === 'reveal_item' && path.includes('\\')) { await invoke('explorer_open', { path: placeOf(path) || path, select: fileName(path) }); return; }
    await invoke(cmd, target(h));
  } catch (e) { toast(String(e)); }
}
async function launch(a) {
  try { await invoke('launch_app', { id: a.id, name: a.name }); toast(`Launching ${a.name}`); loadDock(); }
  catch (e) { toast(String(e)); }
}

// ---------------------------------------------------------------- results panel
function renderAll() {
  const q = hasQuery();
  document.body.classList.toggle('idle', !q && !sel);
  $('results').hidden = !q && !sel && !ttMode;
  renderResults(); renderDetail();
}
// one result: type (in its colour) | name | readable path | size, date, places, copy tag.
// A bar on the left marks the results that have a lit line on the map. sub = another place of a dupe.
function nameRow(h, i, sub) {
  const where = pathOf(h.chain.slice(0, -1));   // sub: the main result's folder path, to compare against
  const cls = `row${h.k < LINES && !sub ? ' lit' : ''}${sel && h.node === sel ? ' on' : ''}${cursor === i ? ' cur' : ''}${sub ? ' sub' : ''}`;
  if (sub) return `<div class="${cls}" data-r="${i}"><span class="k"></span><span class="p2" title="${esc(where)}">${esc(diffPath(where, sub))}</span>${h.noisy ? '<span class="m"><span class="tag">copy / build</span></span>' : ''}</div>`;
  const meta = h.kind === K.FILE ? `${fmt(h.size)} · ${day(h.mtime)}` : h.kind === K.LINK ? 'link' : `${itemsN(h.node.count)} · ${fmt(h.size)}`;
  const places = h.dupes && h.dupes.length ? `<button type="button" class="chip" data-dupes="${i}" aria-expanded="${openDupes.has(h)}">${h.dupes.length + 1} places</button>` : '';
  return `<div class="${cls}" data-r="${i}">
    <span class="k t" style="color:${tintOf(h)}">${esc(extOf(h.name, h.kind))}</span>
    <span class="n" dir="auto">${esc(h.name)}</span>
    <span class="p2" title="${esc(where)}">${esc(shortPath(where))}</span>
    <span class="m">${meta}${places}${h.noisy ? '<span class="tag">copy / build</span>' : ''}${h.tooling ? '<span class="tag">tooling</span>' : ''}</span></div>`;
}
function exactRow(h, i) {
  const where = placeOf(h.path);
  const snip = esc(h.snip).replace(/\u0001/g, '<mark>').replace(/\u0002/g, '</mark>');
  return `<div class="row${selHit === h ? ' on' : ''}${cursor === i ? ' cur' : ''}" data-r="${i}">
    <span class="k t" style="color:${tintOf(h)}">${esc(extOf(h.name, K.FILE))}</span>
    <span class="n" dir="auto">${esc(h.name)}</span>
    <span class="s ex" dir="auto">${snip}</span>
    <span class="p2" title="${esc(where)}">${esc(shortPlace(h.path))} · ${day(h.mtime)}</span></div>`;
}
// a picture in the results: a small copy, never the original (decoding a 20-60 megapixel photo stalled the
// window on every keystroke) - the faces scan's own copy of a photo of someone, else Windows' thumbnail
const thumbSrc = p => 'http://thumb.localhost/' + encodeURIComponent(p);
function photoTile(h, i) {
  const src = h.thumb ? window.__TAURI__.core.convertFileSrc(h.thumb) : thumbSrc(h.path);
  return `<button type="button" class="ptile${selHit === h ? ' on' : ''}${cursor === i ? ' cur' : ''}" data-r="${i}" title="${esc(h.name)} · ${day(h.mtime)}"><img src="${src}" alt="" loading="lazy" decoding="async"></button>`;
}
// a file inside an archive, found by its name
function arcRow(h, i) {
  return `<div class="row${selHit === h ? ' on' : ''}${cursor === i ? ' cur' : ''}" data-r="${i}">
    <span class="k t" style="color:${tintOf(h)}">${esc(extOf(h.name, K.FILE))}</span>
    <span class="n" dir="auto">${esc(h.name)}</span>
    <span class="p2" title="${esc(placeOf(h.path))}">${esc(shortPlace(h.path))}</span>
    <span class="m">${fmt(h.size)}${h.mtime ? ' · ' + day(h.mtime) : ''}</span></div>`;
}
function semRow(h, i) {
  const where = h.chain.length ? pathOf(h.chain.slice(0, -1)) : placeOf(h.path);
  return `<div class="row${selHit === h ? ' on' : ''}${cursor === i ? ' cur' : ''}" data-r="${i}">
    <span class="k" style="color:${tintOf(h)}">${h.pct}<small>%</small></span>
    <span class="n" dir="auto">${esc(h.name)}</span>
    ${h.snip ? `<span class="s" dir="auto">${esc(h.snip)}</span>` : ''}
    <span class="p2" title="${esc(where)}">${esc(h.chain.length ? shortPath(where) : shortPlace(h.path))}</span>
    ${h.copies || h.noisy ? `<span class="m">${h.copies ? `+${h.copies} identical cop${h.copies > 1 ? 'ies' : 'y'} elsewhere` : ''}${h.noisy ? '<span class="tag">copy / build</span>' : ''}</span>` : ''}</div>`;
}
function renderResults() {
  const q = $('q').value.trim();
  rows = [];
  if (!q && ttMode && !sel) { renderTravel(); return; }
  if (!q) { $('rh').textContent = sel ? 'SELECTED' : 'RESULTS'; $('rmeta').textContent = ''; $('rlist').innerHTML = ''; return; }
  if (pq.mode === 'calc') {
    let v = null; try { v = calc(pq.text); } catch { /* not a full sum yet */ }
    $('rh').textContent = 'CALCULATOR'; $('rmeta').textContent = '';
    rows = v == null ? [] : [{ calc: v }];
    $('rlist').innerHTML = v == null ? '<div class="empty">Type a sum: 1250*12 · (3+4)^2 · 15% * 200 · sqrt(2) · pi*2</div>'
      : `<div class="row calc cur" data-r="0"><span class="k t">=</span><span class="n big">${calcText(v)}</span><span class="m">Enter copies it</span></div>`;
    return;
  }
  if (pq.mode === 'alarm') {
    const a = pq.alarm;
    $('rh').textContent = a.kind === 'alarm' ? 'ALARM' : 'TIMER'; $('rmeta').textContent = '';
    rows = [{ alarm: a }];
    $('rlist').innerHTML = `<div class="row tmrow cur" data-r="0"><span class="k t">${a.kind === 'alarm' ? '⏰' : '⏱'}</span><span class="n">${esc(alarmText(a))}</span><span class="m">Enter sets it</span></div>`;
    return;
  }
  if (pq.mode === 'cmd') {
    const list = matchCommands(pq.text);
    $('rh').textContent = 'COMMANDS'; $('rmeta').textContent = '';
    rows = list.map(c => ({ cmd: c })); if (cursor >= rows.length) cursor = 0;
    $('rlist').innerHTML = list.length ? list.map((c, i) => `<div class="row cmd${cursor === i ? ' cur' : ''}${armed === c.key ? ' armed' : ''}" data-r="${i}">
      <span class="k t">›</span><span class="n">${esc(c.label)}</span><span class="m">${armed === c.key ? 'Press Enter again to confirm' : esc('> ' + c.key)}</span></div>`).join('')
      : '<div class="empty">No such command.</div>';
    return;
  }
  const L = leadList(), S2 = secondList();
  $('rh').textContent = lead === 'sem' ? 'BY MEANING' : 'BY NAME';
  $('rmeta').textContent = lead === 'sem' ? `${semMs.toFixed(0)} ms on NPU` : `${num(total)} · ${nameMs.toFixed(0)} ms`;
  let html = (pq.chips.length ? `<div class="fchips">${pq.chips.map(c => `<span>${esc(c)}</span>`).join('')}</div>` : '') + answerCard();
  const add = (h, fn) => { const i = rows.length; rows.push(h); return fn(h, i); };
  if (photos && photos.q === pq.text) {   // "photos of me", "Sam": the photos they are in, newest first -
    // one set per person who fits, each headed by their faces (two people can share a name)
    const person = id => faceNames.find(f => f[0] === id) || [id, '?', false, ''];
    const label = ids => ids.map(id => person(id)[2] ? 'YOU' : person(id)[1].toUpperCase()).join(' & ');
    const face = id => person(id)[3] ? `<img src="${window.__TAURI__.core.convertFileSrc(person(id)[3])}" alt="">` : '';
    if (!photos.sets.length) html += '<div class="sec"><span>PHOTOS</span></div>';
    if (photos.who.unknown.length) html += `<div class="phint">Orbis doesn't know <b dir="auto">${esc(photos.who.unknown.join(' '))}</b> from your photos yet. <button type="button" data-people>Name them in People ›</button></div>`;
    for (const s of photos.sets) {
      html += `<div class="sec"><span><i class="psecf">${s.people.map(face).join('')}</i>PHOTOS OF ${esc(label(s.people))} · ${num(s.hits.length)}${s.hits.length >= 120 ? '+' : ''}</span></div><div class="pgrid">`;
      s.hits.forEach(h => { html += add(h, photoTile); });
      html += '</div>';
    }
  }
  if (exact && exact.q === pq.text) {
    html += `<div class="sec"><span>IN FILES · ${num(exact.total)}${exact.total > exact.hits.length ? ` · top ${exact.hits.length}` : ''}</span><span class="secm">${exact.ms.toFixed(0)} ms</span></div>`;
    exact.hits.forEach(h => { html += add(h, exactRow); });
  }
  if (arcs && arcs.q === pq.text) {   // files inside zip / 7z / rar archives: a few, then the rest on request
    html += `<div class="sec"><span>INSIDE ARCHIVES · ${num(arcs.hits.length)}${arcs.hits.length >= 60 ? '+' : ''}</span></div>`;
    (arcsOpen ? arcs.hits : arcs.hits.slice(0, 4)).forEach(h => { html += add(h, arcRow); });
    if (!arcsOpen && arcs.hits.length > 4) html += `<button type="button" class="more" data-arcmore>+${arcs.hits.length - 4} more inside archives</button>`;
  }
  if (apps.length) { html += '<div class="sec"><span>APPS</span></div>'; apps.forEach(a => { html += add({ app: a }, (x, i) => `<div class="row app${cursor === i ? ' cur' : ''}" data-r="${i}"><span class="k">${iconHtml(a)}</span><span class="n" dir="auto">${esc(a.name)}${a.pinned ? '<i class="pin"></i>' : ''}</span></div>`); }); }
  const rowFn = h => h.src === 'sem' ? semRow : nameRow;
  if (L.length) {
    if (apps.length) html += `<div class="sec"><span>${lead === 'sem' ? 'DOCUMENTS' : 'FILES &amp; FOLDERS'}</span></div>`;
    if (lead === 'sem') L.slice(0, 150).forEach(h => { html += add(h, rowFn(h)); });
    else {
      // name results come grouped by folder: a busy folder shows 3, then "+N more in <folder>"
      const fid = h => h.folder ? h.folder.id : -1;
      let shown = 0;
      for (let i = 0; i < L.length && shown < 150;) {
        let j = i; while (j < L.length && fid(L[j]) === fid(L[i])) j++;
        const group = L.slice(i, j), open = group.length <= 4 || openFolders.has(fid(L[i]));
        for (const h of open ? group : group.slice(0, 3)) {
          html += add(h, nameRow); shown++;
          if (openDupes.has(h)) { const ref = pathOf(h.chain.slice(0, -1)); h.dupes.forEach(d => { html += add(d, (x, k) => nameRow(x, k, ref)); }); }
        }
        if (!open) html += `<button type="button" class="more" data-folder="${fid(L[i])}">+${group.length - 3} more in ${esc(group[0].folder ? group[0].folder.name : 'this folder')}</button>`;
        i = j;
      }
      if (L.length > shown) html += `<div class="empty">Top ${shown} of ${num(total)}. Add a word to narrow it down.</div>`;
    }
  }
  if (S2.length) {
    const shown = moreSecond ? S2.slice(0, 60) : S2.slice(0, 4);
    html += `<div class="sec"><span>${lead === 'sem' ? `ALSO BY NAME · ${num(total)}` : 'ALSO BY MEANING'}</span>${S2.length > 4 ? `<button type="button" data-more>${moreSecond ? 'LESS' : 'MORE'}</button>` : ''}</div>`;
    shown.forEach(h => { html += add(h, rowFn(h)); });
  }
  if (!rows.length && exactWanted(pq.text) && setting('fulltext', true)) html += `<div class="empty">${textInfo && textInfo.files ? `Not in the names, and not inside your ${num(textInfo.files)} documents.` : 'Not in the names. Orbis is still reading your documents for exact text.'}</div>`;
  else if (!rows.length) html += semState === 'busy' ? '<div class="empty">Reading meaning…</div>' : '<div class="empty">Nothing found. Try fewer words, or describe what is inside the file.</div>';
  $('rlist').innerHTML = html;
  const cur = $('rlist').querySelector('.cur'); if (cur) cur.scrollIntoView({ block: 'nearest' });
  if (qlOn && rows[cursor] !== qlFor) { if (canQuick(rows[cursor])) openQuick(rows[cursor]); else closeQuick(); }
}
// drag a result out of Orbis (into Explorer, an email, WhatsApp...): press, move a few pixels, drop
let dragOut = null, dragged = false;
$('rlist').addEventListener('pointerdown', e => {
  const r = e.target.closest('[data-r]'), h = r && rows[+r.dataset.r];
  dragOut = e.button === 0 && h && (h.node || h.path) && h.kind !== K.ROOT && h.kind !== K.DRIVE ? { x: e.clientX, y: e.clientY, h } : null;
  dragged = false;
});
$('rlist').addEventListener('pointermove', e => {
  if (!dragOut || !(e.buttons & 1) || Math.hypot(e.clientX - dragOut.x, e.clientY - dragOut.y) < 8) return;
  const h = dragOut.h; dragOut = null; dragged = true;
  invoke('drag_out', { paths: [hitPath(h)] }).catch(err => toast(String(err)));
});
addEventListener('pointerup', () => { dragOut = null; });
$('rlist').addEventListener('click', e => {
  if (dragged) { dragged = false; return; }   // that was a drag, not a click
  if (e.target.closest('[data-more]')) { moreSecond = !moreSecond; renderResults(); return; }
  const dp = e.target.closest('[data-dupes]');
  if (dp) { const h = rows[+dp.dataset.dupes]; if (openDupes.has(h)) openDupes.delete(h); else openDupes.add(h); renderResults(); return; }
  if (e.target.closest('[data-arcmore]')) { arcsOpen = true; renderResults(); return; }
  if (e.target.closest('[data-people]')) { openPeople(); return; }
  const mf = e.target.closest('[data-folder]');
  if (mf) { openFolders.add(+mf.dataset.folder); renderResults(); return; }
  const r = e.target.closest('[data-r]'); if (!r) return;
  const h = rows[+r.dataset.r]; cursor = +r.dataset.r;
  if (h.calc != null || h.cmd || h.app) actOn(h); else select(h);   // a file or folder: show its details
});
// right-click an app (here or in the list on the left) to pin or unpin it
$('rlist').addEventListener('contextmenu', e => { const r = e.target.closest('[data-r]'), h = r && rows[+r.dataset.r]; if (h && h.app) { e.preventDefault(); togglePin(h.app); } });
$('rlist').addEventListener('dblclick', e => { const r = e.target.closest('[data-r]'); const h = r && rows[+r.dataset.r]; if (h && (h.node || h.path)) act('open_item', h); });
$('rlist').addEventListener('mouseover', e => { const r = e.target.closest('[data-r]'); const h = r ? rows[+r.dataset.r] : null; const n = h && !h.app ? h : null; if (n !== hl) { hl = n; litVer++; } });
$('rlist').addEventListener('mouseleave', () => { if (hl) { hl = null; litVer++; } });

let ejectable = new Set();   // the USB drives and SD cards plugged in now ("E:"); kept by loadEjectable
function renderDetail() {
  const el = $('detail');
  if (!selHit) { el.hidden = true; return; }
  el.hidden = false;
  const h = selHit, d = selInfo;
  const out = d && ejectable.has((d.path || '').replace(/\\$/, '').toUpperCase()) ? d.path.slice(0, 2).toUpperCase() : '';   // a USB drive or SD card itself
  const acts = isDir => `<div class="acts"><button class="pri" data-a="open_item">OPEN</button><button data-a="preview">PREVIEW</button><button data-a="reveal_item" title="Show it in its folder">FOLDER</button>${isDir ? '<button data-a="vscode_item" title="Open in VS Code">VS CODE</button>' : ''}<button data-a="ws" title="Add to a workspace">WORKSPACE</button><button data-a="copy" title="Copy the full path">COPY PATH</button>${out ? `<button data-a="eject" data-ej="${out}" title="Safely remove ${out}">EJECT</button>` : ''}</div>`;
  if (!h.node) {   // a document the map does not hold
    el.innerHTML = `<div class="nm" dir="auto">${esc(h.name)}</div><div class="pa" dir="auto">${esc(showPath(h.path))}</div>
      <dl><dt>SIZE</dt><dd>${fmt(h.size)}</dd><dt>CHANGED</dt><dd>${day(h.mtime)}</dd></dl>${acts(false)}`;
    return;
  }
  if (!d) { el.innerHTML = `<div class="nm" dir="auto">${esc(h.name)}</div><div class="pa">Loading…</div>`; return; }
  const isFile = d.kind === K.FILE || d.kind === K.LINK;
  const type = d.kind === K.DIR && d.is_repo ? 'Folder · Git repository' : KIND_LABEL[d.kind];
  const z = d.zone, src = z && (z.host || z.referrer);
  el.innerHTML = `<div class="nm" dir="auto">${esc(d.name)}</div><div class="pa" dir="auto">${esc(d.path)}</div>
    <dl><dt>TYPE</dt><dd>${type}</dd><dt>SIZE</dt><dd>${fmt(d.size)}${isFile ? '' : ` · ${itemsN(d.count)}`}</dd>
    <dt>CHANGED</dt><dd>${day(d.mtime)}</dd>
    ${d.came_from ? `<dt>CAME FROM</dt><dd dir="auto" title="${esc(d.came_from[1])}">${esc(d.came_from[0])}</dd>` : ''}
    ${isFile && src ? `<dt>DOWNLOADED</dt><dd>${esc(src)}</dd>` : ''}</dl>
    ${h.snip ? `<div class="pa" dir="auto" style="color:var(--ink);opacity:.8">${esc(h.snip)}</div>` : ''}${acts(!isFile)}<div class="wspick"></div>`;
}
$('detail').addEventListener('click', e => {
  const b = e.target.closest('[data-a]'); if (!b || !selHit) return;
  if (b.dataset.a === 'eject') { ejectDrive(b.dataset.ej); return; }
  if (b.dataset.a === 'preview') { openQuick(selHit); return; }
  if (b.dataset.a === 'ws') { addToWorkspace(selHit); return; }
  if (b.dataset.a === 'copy') { const p = selInfo ? selInfo.path : selHit.path; navigator.clipboard.writeText(p || '').then(() => toast('Path copied')); return; }
  act(b.dataset.a, selHit);
});

// ---------------------------------------------------------------- quick preview
// Space on a result (after moving to it with the arrows) shows it right here: pictures, PDFs, video
// and sound straight from disk, text and code, Word / Excel / PowerPoint, a folder's contents. While it
// is open the arrows flip through the results; Space or Esc closes it.
let qlOn = false, qlFor = null, listMode = false, qlSeq = 0;
const QL_IMG = 'jpg jpeg png gif webp bmp svg ico avif'.split(' '), QL_VID = 'mp4 webm mov m4v ogv'.split(' '), QL_AUD = 'mp3 wav ogg m4a flac aac opus'.split(' ');
const QL_OFFICE = 'docx xlsx xlsm pptx'.split(' ');
const QL_TEXT = ('txt md csv tsv log ini cfg conf json xml yml yaml toml sql html htm css scss js mjs cjs ts tsx jsx py rs go java kt c h cpp hpp cs php rb swift dart lua ' +
  'sh bat cmd ps1 psm1 vue svelte env gitignore editorconfig properties gradle csproj sln reg srt vtt').split(' ');
const hitPath = h => h.path || (h.chain ? pathOf(h.chain) : '');
const canQuick = h => !!h && !!(h.node || h.path) && h.kind !== K.ROOT && h.kind !== K.DRIVE;
function toggleQuick() { if (qlOn) closeQuick(); else openQuick(rows[cursor]); }
function closeQuick() { qlOn = false; qlFor = null; $('ql').hidden = true; $('qlb').innerHTML = ''; }
async function openQuick(h) {
  if (!canQuick(h)) return;
  if (qlOn && qlFor === h) return;
  qlOn = true; qlFor = h; const my = ++qlSeq;
  const path = hitPath(h), isDir = h.kind === K.DIR || h.kind === K.TOOL || h.kind === K.LINK;
  const ext = isDir ? '' : (h.name.split('.').pop() || '').toLowerCase();
  let src = window.__TAURI__.core.convertFileSrc(path);
  const meta = isDir ? `${h.node ? itemsN(h.node.count) + ' · ' : ''}${fmt(h.size)}` : `${fmt(h.size)} · ${day(h.mtime)}`;
  $('qlh').innerHTML = `<span class="k t" style="color:${tintOf(h)}">${esc(extOf(h.name, h.kind))}</span><div><b dir="auto">${esc(h.name)}</b><small dir="auto">${esc(showPath(path))} · ${meta}</small></div>
    <button type="button" data-ql="open_item">OPEN</button><button type="button" data-ql="reveal_item">FOLDER</button><button type="button" data-ql="close" aria-label="Close preview">×</button>`;
  const body = $('qlb'), put = html => { if (my === qlSeq) body.innerHTML = html; };
  $('ql').hidden = false;
  // inside an archive: pictures, PDFs, video and sound are shown from a copy taken out of it
  if (inArc(path) && (QL_IMG.includes(ext) || ext === 'pdf' || QL_VID.includes(ext) || QL_AUD.includes(ext))) {
    put('<div class="qle">Taking it out of the archive…</div>');
    try { src = window.__TAURI__.core.convertFileSrc(await invoke('inside_path', { path })); }
    catch (e) { put(`<div class="qle">${esc(String(e))}</div>`); return; }
    if (my !== qlSeq) return;
  }
  if (isDir && h.node) {
    put('<div class="qle">Loading…</div>');
    try {
      const items = await invoke('folder_items', { id: h.node.id });
      put(items.length ? `<div class="qlf">${items.map(c => { const f = c.kind === K.FILE; return `<div><span class="k t">${esc(extOf(c.name, c.kind))}</span><span dir="auto">${esc(c.name)}</span><small>${f ? fmt(c.size) : itemsN(c.count)}</small></div>`; }).join('')}</div>` : '<div class="qle">This folder is empty.</div>');
    } catch (e) { put(`<div class="qle">${esc(String(e))}</div>`); }
  } else if (QL_IMG.includes(ext)) put(`<img class="qli" src="${src}" alt="">`);
  else if (ext === 'pdf') put(`<iframe class="qlp" src="${src}#toolbar=0&view=FitH" title="PDF preview"></iframe>`);
  else if (QL_VID.includes(ext)) put(`<video class="qli" src="${src}" controls autoplay muted></video>`);
  else if (QL_AUD.includes(ext)) put(`<div class="qle"><audio src="${src}" controls autoplay></audio></div>`);
  else if (QL_OFFICE.includes(ext)) {
    put('<div class="qle">Reading…</div>');
    try {
      const o = await invoke('preview_office', { path });
      if (o.kind === 'sheet') put(`<div class="qls"><table>${o.rows.map(r => `<tr>${r.map(c => `<td dir="auto">${esc(c)}</td>`).join('')}</tr>`).join('')}</table></div>`);
      else if (o.kind === 'slides') put(`<div class="qld">${o.slides.map((s, i) => `<section><i>SLIDE ${i + 1}</i>${s.map(p => `<p dir="auto">${esc(p)}</p>`).join('')}</section>`).join('')}</div>`);
      else put(`<div class="qld">${o.paras.map(p => `<p dir="auto">${esc(p)}</p>`).join('') || '<p>No text in this document.</p>'}</div>`);
    } catch (e) { put(`<div class="qle">${esc(String(e))}</div>`); }
  } else if (QL_TEXT.includes(ext) || !ext.includes(' ') && h.size < 300000 && !/^(exe|dll|msi|zip|rar|7z|iso|bin|dat|db|sys|lnk|doc|xls|ppt|psd|ai|mkv|avi|heic|tif|tiff|raw)$/.test(ext)) {
    put('<div class="qle">Reading…</div>');
    try { const t = await invoke('preview_text', { path }); put(`<pre class="qlt" dir="auto">${esc(t.text)}</pre>${t.truncated ? '<div class="qle">Showing the first 300 KB.</div>' : ''}`); }
    catch (e) { put(`<div class="qle">No preview for this type.<br><small>Enter opens it.</small></div>`); }
  } else put(`<div class="qle"><span class="big t" style="color:${tintOf(h)}">${esc(extOf(h.name, h.kind))}</span>No preview for this type.<br><small>Enter opens it.</small></div>`);
}
$('qlh').addEventListener('click', e => {
  const b = e.target.closest('[data-ql]'); if (!b || !qlFor) return;
  if (b.dataset.ql === 'close') closeQuick(); else act(b.dataset.ql, qlFor);
});

// the other screens show a large preview of what this screen points at: the picked result, or the
// one under the arrows
let compKey = '';
setInterval(() => {
  const h = selHit || (hasQuery() || ttMode ? rows[cursor] : null);
  const ok = !!h && !!(h.node || h.path) && !h.app && !h.web && !h.cmd && h.kind !== K.ROOT && h.kind !== K.DRIVE;
  const key = ok ? hitPath(h) : '';
  if (key === compKey) return;
  compKey = key;
  window.__TAURI__.event.emit('orbis-focus', ok ? { path: key, name: h.name || key.split('\\').pop(), kind: h.kind || K.FILE, size: h.size || 0, mtime: h.mtime || 0, id: h.node ? h.node.id : null } : null).catch(() => {});
}, 250);
// typing on another screen lands here
listen('type-key', e => { const q = $('q'); q.focus(); q.value += e.payload; q.setSelectionRange(q.value.length, q.value.length); q.dispatchEvent(new Event('input')); });

// F1 (or the footer): every key and shortcut, in one quiet list; the footer keeps just three
function toggleKeys(show) { const d = $('keysd'); d.hidden = show === undefined ? !d.hidden : !show; if (d.hidden) $('q').focus(); }
$('keysbtn').onclick = () => toggleKeys(true);
$('keysd').addEventListener('click', e => { if (e.target === $('keysd') || e.target.closest('[data-keysx]')) toggleKeys(false); });

let tt; function toast(m) { const t = $('toast'); t.textContent = m; t.hidden = false; clearTimeout(tt); tt = setTimeout(() => t.hidden = true, 2400); }

// ---------------------------------------------------------------- small widgets
// app icons in the theme's colours: each icon's light and shade are remapped onto three tones of the
// theme (deep, accent, bright), so every icon matches whichever theme is on and changes with it
const iconRaw = new Map(), iconThemed = new Map();
const rgbArr = hex => rgbOf(hex).split(',').map(Number);
const mixArr = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
function themeIcon(id) {
  const key = themeKey + '|' + id, src = iconRaw.get(id);
  if (iconThemed.has(key) || !src) return Promise.resolve();
  return new Promise(res => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas'); c.width = c.height = 48;
      const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(img, 0, 0, 48, 48);
      const d = x.getImageData(0, 0, 48, 48), p = d.data, acc = rgbArr(theme.acc);
      const dark = theme.light ? rgbArr(theme.lit) : mixArr(rgbArr(theme.bg), acc, .45);
      const bright = theme.light ? mixArr(rgbArr(theme.bg), acc, .35) : rgbArr(theme.lit);
      for (let i = 0; i < p.length; i += 4) {
        if (!p[i + 3]) continue;
        const L = (p[i] * .299 + p[i + 1] * .587 + p[i + 2] * .114) / 255;
        const [a, b, t] = L < .5 ? [dark, acc, L * 2] : [acc, bright, (L - .5) * 2];
        p[i] = a[0] + (b[0] - a[0]) * t; p[i + 1] = a[1] + (b[1] - a[1]) * t; p[i + 2] = a[2] + (b[2] - a[2]) * t;
      }
      x.putImageData(d, 0, 0); iconThemed.set(key, c.toDataURL()); res();
    };
    img.onerror = () => res();
    img.src = src;
  });
}
async function ensureIcons(list) {
  const want = [...new Set(list.map(a => a.id))].filter(id => !iconRaw.has(id));
  if (want.length) {
    try { const got = await invoke('app_icons', { ids: want }); want.forEach(id => iconRaw.set(id, got[id] || '')); }
    catch { return; }
  }
  await Promise.all(list.map(a => themeIcon(a.id)));
}
const iconHtml = a => { const u = iconThemed.get(themeKey + '|' + a.id); return u ? `<img class="aicon" src="${u}" alt="">` : `<span class="badge">${esc(initials(a.name))}</span>`; };

// ---------------------------------------------------------------- the taskbar
// A floating bar at the bottom, like Windows' taskbar: your pinned apps and the ones you use most, then every
// app with a window open, then each folder open in Explorer. Real icons in their own colours; a line under an
// app that is running (long under the one in front); a red count or dot when a window wants attention (a chat
// app's new message), with a bubble above it saying what. Click: to the front, or down when it is already in
// front; an app with several windows goes through them, and hovering lists them. Shift+click or middle-click:
// a new window. Right-click: new window, pin, close. Rust (taskbar.rs) follows Windows' own taskbar messages.
let dockApps = [], tbWins = [], tbItems = [], tbFolders = [], tbTools = [], tbWinPins = 0;
const tbSame = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const tbWinPin = a => dockApps.slice(0, tbWinPins).some(x => tbSame(x.id, a.id));
// a pinned app's icon key: its program when Windows pinned a program's path, else its Start-menu entry
const tbAppKey = id => /^[a-z]:\\/i.test(id) ? id : 'shell:AppsFolder\\' + id;
const tbIcon = new Map();                       // program path or shell:AppsFolder\<id> -> PNG ('' when none)
const tbKeyOf = w => w.aumid ? 'shell:AppsFolder\\' + w.aumid : w.exe;
const unread = w => { const m = /^\((\d{1,4})\+?\)|\((\d{1,4})\+?\)\s*$/.exec(w.title); return m ? +(m[1] || m[2]) : 0; };
// the essentials at the very left, always there: Orbis Explorer, Downloads, timers, Settings, Task Manager.
// Their windows gather under them (Orbis Explorer's windows, Settings, Task Manager) instead of further along.
const tbFolderSvg = inner => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 6.5A2 2 0 0 1 4 4.5h5l2 2.2h9A2 2 0 0 1 22 8.7V18a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z" fill="#f2b84b"/><path d="M2 9.5h20V18a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z" fill="#ffd66e"/>${inner}</svg>`;
let tbDownloadsDir = null;
async function tbDownloads() {
  if (tbDownloadsDir == null) { try { const p = await invoke('fs_places'); tbDownloadsDir = ((p.folders || []).find(f => f[0] === 'Downloads') || [])[1] || ''; } catch { tbDownloadsDir = ''; } }
  return tbDownloadsDir;
}
const tbOpen = p => p.catch(e => toast(String(e)));
const TB_TOOLS = [
  { key: 'tool:explorer', name: 'Orbis Explorer', svg: tbFolderSvg('<ellipse cx="12" cy="14.7" rx="6" ry="2.3" fill="none" stroke="#2f7fd8" stroke-width="1.4" transform="rotate(-16 12 14.7)"/><circle cx="12" cy="14.7" r="2" fill="#2f7fd8"/>'),
    match: w => /\\orbis\.exe$/i.test(w.exe) && /(^| - )Orbis Explorer$/.test(w.title), open: () => tbOpen(invoke('explorer_open', { path: '' })) },
  { key: 'tool:downloads', name: 'Downloads', svg: tbFolderSvg('<path d="M12 10.6v6m-2.8-2.8 2.8 2.8 2.8-2.8" fill="none" stroke="#1f7ae0" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>'),
    open: async () => tbOpen(invoke('explorer_open', { path: await tbDownloads() })) },
  { key: 'tool:timers', name: 'Timers & alarms', newLabel: 'Open timers', svg: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.4 6.4 7.2 3.8M19.6 6.4l-2.8-2.6M7.2 20.6l1.4-1.5M16.8 20.6l-1.4-1.5" stroke="#e5484d" stroke-width="1.9" stroke-linecap="round"/><circle cx="12" cy="13" r="7.4" fill="#fff" stroke="#e5484d" stroke-width="1.8"/><path d="M12 8.7V13l2.9 1.8" fill="none" stroke="#2b2b2b" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    open: () => openTimers() },
  { key: 'tool:settings', name: 'Settings', icon: 'shell:AppsFolder\\windows.immersivecontrolpanel_cw5n1h2txyewy!microsoft.windows.immersivecontrolpanel',
    svg: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="7" fill="none" stroke="#8a8f98" stroke-width="3.2" stroke-dasharray="3 2.4"/><circle cx="12" cy="12" r="3.4" fill="#8a8f98"/></svg>',
    match: w => /immersivecontrolpanel/i.test(w.aumid) || /\\SystemSettings\.exe$/i.test(w.exe), open: () => tbOpen(invoke('run_command', { name: 'settings' })) },
  { key: 'tool:taskmgr', name: 'Task Manager', icon: 'C:\\Windows\\System32\\Taskmgr.exe',
    svg: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5" fill="#2f7fd8"/><path d="M5.5 14h3l1.6-4 2.6 7 1.8-4.5h4" fill="none" stroke="#fff" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    match: w => /\\taskmgr\.exe$/i.test(w.exe), open: () => tbOpen(invoke('run_command', { name: 'taskmgr' })) },
];
// the timers' state for their button (the timers section loads further down; until then, none)
function tbTimerState() { let t = []; try { t = timers; } catch {} return { n: t.length, ring: t.some(x => x.ringing), next: t.filter(x => !x.ringing).sort((a, b) => a.due - b.due)[0] }; }
const tbTimerTip = s => 'Timers & alarms' + (s.ring ? ' · RINGING' : s.next ? ` · ${s.next.kind === 'alarm' ? 'alarm at ' + fmtWhen(s.next.due) : tmClock(tmLeft(s.next)) + ' left'}${s.n > 1 ? ` (+${s.n - 1})` : ''}` : ' (Ctrl+T)');
let tbTmSig = '';
function tbTimersMark() {
  const s = tbTimerState(), sig = s.n + '|' + s.ring;
  if (sig !== tbTmSig) { renderDock(); return; }
  const b = $('dock').querySelector('[data-tb="tool:timers"]'); if (b) b.title = tbTimerTip(s);
}
// one screen's buttons. The main screen's bar has the essentials and the pinned apps (with their windows that
// are on this screen); the other screen's bar has only what is open over there (`pre` keeps its keys apart).
function tbGroup(wins, main, pre = '') {
  const tools = TB_TOOLS.map(t => ({ key: pre + t.key, tool: t, name: t.name, wins: [] }));
  const items = main ? dockApps.map(a => ({ key: 'app:' + a.id, app: a, wins: [] })) : [], folders = [];
  for (const w of wins) {
    const tl = tools.find(t => t.tool.match && t.tool.match(w));
    if (tl) { tl.wins.push(w); continue; }
    if (w.folder) { folders.push({ key: pre + 'dir:' + w.hwnd, folder: w.folder, wins: [w] }); continue; }
    // its app by the Start menu's id, else a pin whose id is the window's own app id or program
    let it = (w.app_id && items.find(i => i.app && tbSame(i.app.id, w.app_id))) || items.find(i => i.app && (tbSame(i.app.id, w.aumid) || tbSame(i.app.id, w.exe)))
      || items.find(i => !w.app_id && i.group === w.group);
    if (!it) { it = { key: pre + 'grp:' + (w.app_id || w.group), group: w.group, app: w.app_id ? { id: w.app_id, name: w.name, pinned: w.pinned } : null, name: w.name, wins: [] }; items.push(it); }
    it.wins.push(w);
  }
  return { tools: main ? tools : tools.filter(t => t.wins.length), items, folders };
}
const tbFar = new Map();                        // the other screens' buttons, by key
const tbFind = key => tbTools.find(i => i.key === key) || tbItems.find(i => i.key === key) || tbFolders.find(i => i.key === key) || tbFar.get(key);
const tbName = it => it.folder ? it.folder.split('\\').filter(Boolean).pop() || it.folder : (it.app ? it.app.name : it.name);
function tbIconHtml(it) {
  if (it.tool) { const live = it.tool.icon && tbIcon.get(it.tool.icon); return live ? `<img src="${live}" alt="">` : it.tool.svg; }
  const raw = it.app && iconRaw.get(it.app.id), w = it.wins[0], live = w && tbIcon.get(tbKeyOf(w));
  const src = raw || live || (it.app && tbIcon.get(tbAppKey(it.app.id)));
  return src ? `<img src="${src}" alt="">` : `<span class="tbb">${esc(initials(tbName(it)))}</span>`;
}
function renderDock() {
  // each window goes on the bar of the screen it is on: this screen's, or an other-screen view's
  const views = tbViews(), mine = [], far = new Map(views.map(v => [v.label, []]));
  for (const w of tbWins) { const v = views.find(v => tbOnView(w, v.g)); (v ? far.get(v.label) : mine).push(w); }
  const g = tbGroup(mine, true); tbTools = g.tools; tbItems = g.items; tbFolders = g.folders;
  const btn = it => {
    const n = it.wins.reduce((s, w) => s + unread(w), 0), act = it.wins.some(w => w.active);
    let flash = it.wins.some(w => w.flashing), on = it.wins.length > 0, extra = '';
    let tip = tbName(it) + (it.wins.length === 1 ? ' · ' + it.wins[0].title : it.wins.length > 1 ? ` · ${it.wins.length} windows` : '');
    if (it.key === 'tool:timers') {                             // a count while timers run; it shakes while one rings
      const s = tbTimerState(); tbTmSig = s.n + '|' + s.ring;
      flash = s.ring; on = s.n > 0; tip = tbTimerTip(s);
      if (s.n && !s.ring) extra = `<b class="tbn acc">${s.n}</b>`;
    }
    const cls = ['tbi', on ? 'run' : '', act ? 'front' : '', flash ? 'flash' : '', it.wins.length > 1 ? 'many' : ''].filter(Boolean).join(' ');
    return `<button type="button" class="${cls}" data-tb="${esc(it.key)}" title="${esc(tip)}" aria-label="${esc(tip)}">${tbIconHtml(it)}${n ? `<b class="tbn">${n > 99 ? '99+' : n}</b>` : flash ? '<b class="tbn dot"></b>' : extra}<i class="tbline"></i></button>`;
  };
  const folder = it => `<button type="button" class="tbf${it.wins[0].active ? ' front' : ''}" data-tb="${esc(it.key)}" title="${esc(it.folder)}"><svg width="16" height="14" viewBox="0 0 16 14" aria-hidden="true"><path d="M1 2.5A1.5 1.5 0 0 1 2.5 1h3.4l1.6 1.8h6A1.5 1.5 0 0 1 15 4.3v7.2A1.5 1.5 0 0 1 13.5 13h-11A1.5 1.5 0 0 1 1 11.5z" fill="#f2c55c"/><path d="M1 5h14v6.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 1 11.5z" fill="#ffd66e"/></svg><span dir="auto">${esc(tbName(it))}</span><i class="tbline"></i></button>`;
  // essentials | pinned | other open apps | folders, a thin line between the groups there are
  const html = g => {
    const fixed = g.items.filter(i => i.key.startsWith('app:')), others = g.items.filter(i => !i.key.startsWith('app:'));
    return [g.tools.map(btn), fixed.map(btn), others.map(btn), g.folders.map(folder)].filter(x => x.length).map(x => x.join('')).join('<i class="tbsep"></i>');
  };
  $('dock').innerHTML = html(g);
  tbFar.clear();
  const bars = {};
  // this screen's bar is a window of its own (on top of everything): it gets this screen's buttons too
  const ownBar = tbGeo.has('bar-main');
  // (with the bars on, or on their way in full screen, this page's own bar stays out of sight)
  let soon = false; try { soon = kiosk && !saverOn && Date.now() < barsDue; } catch { /* still starting */ }
  document.body.classList.toggle('barwin', ownBar || barsUp || soon);
  if (ownBar) bars['bar-main'] = { html: html(g), items: Object.fromEntries([...g.tools, ...g.items, ...g.folders].map(it => [it.key, tbPack(it)])) };
  for (const [label, ws] of far) {
    const fg = tbGroup(ws, false, label + '|'), all = [...fg.tools, ...fg.items, ...fg.folders];
    all.forEach(it => tbFar.set(it.key, it));
    bars[label] = { html: html(fg), items: Object.fromEntries(all.map(it => [it.key, tbPack(it)])) };
  }
  tbSend(bars);
  // icons of apps the Start menu doesn't have: from the program itself
  // (and a pinned app's, from its Start-menu entry or program, when the saved icons have none)
  const bare = [...tbItems, ...tbFar.values()].filter(i => i.app && iconRaw.has(i.app.id) && !iconRaw.get(i.app.id)).map(i => tbAppKey(i.app.id));
  const want = [...new Set([...TB_TOOLS.map(t => t.icon), ...tbWins.filter(w => !(w.app_id && iconRaw.get(w.app_id))).map(tbKeyOf), ...bare])].filter(k => k && !tbIcon.has(k));
  if (want.length) { want.forEach(k => tbIcon.set(k, '')); invoke('taskbar_icons', { keys: want }).then(m => { for (const k in m) tbIcon.set(k, m[k]); renderDock(); }).catch(() => {}); }
  const ids = [...new Set([...tbItems, ...tbFar.values()].filter(i => i.app && !iconRaw.has(i.app.id)).map(i => i.app))];
  if (ids.length) ensureIcons(ids).then(renderDock);
  if (!$('tbpop').hidden && tbPopFor) tbShowPop(tbPopFor, true);
  tbRoom();
}
// ---- a bar on each screen: with Orbis full screen here and its other-screen view on another screen, that
// screen has its own bar with the windows open on it (as Windows' taskbar does on every screen). This page
// works out both and sends the other screen its buttons; that page shows them and sends its clicks back here.
const tbGeo = new Map();                        // the other screens' views: label -> {x, y, w, h}
let tbSent = '', tbRT = 0, barsUp = false;
// in full screen the bars' own windows are on their way for a few seconds: this page's bar waits for them
let barsDue = Date.now() + 8000;
setTimeout(() => renderDock(), 8100);
function tbViews() {
  try { if (!kiosk || saverOn) return []; } catch { return []; }
  // the taskbar's own windows (one per screen): this screen's is bar-main, the others are views like the
  // other screens' pages were
  const own = [...tbGeo].filter(([l]) => l.startsWith('bar-'));
  if (own.length) return own.filter(([l]) => l !== 'bar-main').map(([label, g]) => ({ label, g }));
  if (!document.body.classList.contains('others')) return [];
  const me = { x: screenX, y: screenY, w: innerWidth, h: innerHeight };
  return [...tbGeo].map(([label, g]) => ({ label, g })).filter(v => !tbInside(v.g.x + v.g.w / 2, v.g.y + v.g.h / 2, me));
}
const tbInside = (x, y, r) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
// on that view's screen: the middle of the window's screen falls inside it
const tbOnView = (w, g) => !!w.mon && w.mon[2] > 0 && tbInside(w.mon[0] + w.mon[2] / 2, w.mon[1] + w.mon[3] / 2, g);
const tbPack = it => ({ name: tbName(it), menu: tbMenu(it), jump: tbJumpId(it), wins: it.wins.map(w => ({ hwnd: w.hwnd, title: w.title, active: w.active, minimized: w.minimized, flashing: w.flashing })) });
function tbSend(bars) {
  const sig = JSON.stringify(bars);
  if (sig === tbSent) return;
  tbSent = sig;
  window.__TAURI__.event.emit('bar-half', { bars }).catch(() => {});
}
listen('bar-geo', e => { const g = e.payload; if (!g || !g.label) return; g.gone ? tbGeo.delete(g.label) : tbGeo.set(g.label, g); renderDock(); });
// the taskbar's windows went away (Orbis out of full screen): this page's own bar again
listen('bars-on', e => { barsUp = !!e.payload; if (!e.payload) for (const k of [...tbGeo.keys()]) if (k.startsWith('bar-')) tbGeo.delete(k); tbSent = ''; renderDock(); tbAsk(); });
invoke('bars_on').then(on => { if (!!on !== barsUp) { barsUp = !!on; renderDock(); } }).catch(() => {});
listen('bar-do', e => {                                         // a click on the other screen's half
  const a = e.payload || {}, it = a.key ? tbFind(a.key) : null;
  if (a.act === 'click' && it) tbClick(it, { shiftKey: !!a.shift, button: a.button || 0 });
  else if (a.act === 'menu' && it) tbDo(it, a.k);
  else if (a.act === 'win') tbActivate({ hwnd: a.hwnd }, false);
  else if (a.act === 'close') invoke('taskbar_close', { hwnd: a.hwnd });
});
const tbAsk = () => { tbGeo.clear(); window.__TAURI__.event.emit('bar-ask').catch(() => {}); renderDock(); };
listen('others', () => setTimeout(tbAsk, 0));                  // after the page has noted the other screens
setTimeout(tbAsk, 600);
addEventListener('resize', () => { clearTimeout(tbRT); tbRT = setTimeout(renderDock, 250); });
// a narrow window: the bar reaches under the search box, so the box (and its results) sit above the bar
function tbRoom() {
  const d = $('dock'), s = document.querySelector('.search'); if (!d || !s) return;
  const dr = d.getBoundingClientRect(), sr = s.getBoundingClientRect();
  document.body.classList.toggle('tbup', dr.width > 0 && dr.right > innerWidth - 24 - sr.width - 14);
}
addEventListener('resize', tbRoom);

// The bar at the bottom of a screen fits the strip Windows keeps there for its own taskbar (the screen's height
// minus its work area), so a maximized window ends where the bar begins. In a smaller window, or with the taskbar
// elsewhere or hidden, the bar keeps its own height.
function barFit() {
  const strip = screen.height - screen.availHeight - Math.max(0, (screen.availTop ?? 0) - (screen.top ?? screen.availTop ?? 0));
  const atBottom = innerHeight >= screen.height - 2 && strip >= 36 && strip <= 90;
  document.body.classList.toggle('tbfit', atBottom);
  if (atBottom) document.documentElement.style.setProperty('--tbh', strip + 'px');
}
addEventListener('resize', barFit); barFit(); setInterval(barFit, 5000);
async function tbActivate(w, toggle = true) { try { await invoke('taskbar_activate', { hwnd: w.hwnd, toggle }); } catch (e) { toast(String(e)); } }
async function tbNew(it) {
  if (it.tool) { it.tool.open(); return; }
  if (it.app && !it.folder) { launch(it.app); return; }
  const w = it.wins[0]; if (!w) return;
  try { await invoke('taskbar_new', { exe: w.exe, aumid: w.aumid, folder: it.folder || '' }); toast(`New ${tbName(it)} window`); } catch (e) { toast(String(e)); }
}
function tbClick(it, e) {
  if (e.shiftKey || e.button === 1) { tbNew(it); return; }
  if (!it.wins.length) { it.tool ? it.tool.open() : launch(it.app); return; }
  if (it.wins.length === 1) { tbActivate(it.wins[0]); return; }
  const i = it.wins.findIndex(w => w.active);                 // several: the next one each click
  tbActivate(it.wins[i < 0 ? 0 : (i + 1) % it.wins.length], false);
}
document.body.insertAdjacentHTML('beforeend', `<div class="tbpop" id="tbpop" hidden></div><div class="tbmenu" id="tbmenu" role="menu" hidden></div>`);
let tbPopFor = null, tbPopT = 0, tbHideT = 0;
const tbAnchor = (el, box) => { const r = el.getBoundingClientRect(), w = box.offsetWidth; box.style.left = Math.max(8, Math.min(innerWidth - w - 8, r.left + r.width / 2 - w / 2)) + 'px'; box.style.bottom = (innerHeight - r.top + 8) + 'px'; };
function tbShowPop(key, refresh) {
  const it = tbFind(key), el = $('dock').querySelector(`[data-tb="${CSS.escape(key)}"]`), p = $('tbpop');
  if (!it || !el || !it.wins.length) { p.hidden = true; tbPopFor = null; return; }
  tbPopFor = key;
  p.innerHTML = `<div class="tbph">${esc(tbName(it))}</div>` + it.wins.map(w => `<div class="tbpw${w.active ? ' front' : ''}${w.flashing ? ' flash' : ''}" data-hw="${w.hwnd}"><span dir="auto">${esc(w.title)}</span>${w.minimized ? '<small>minimised</small>' : ''}<button type="button" data-hwx="${w.hwnd}" aria-label="Close ${esc(w.title)}">×</button></div>`).join('');
  p.hidden = false; if (!refresh) tbAnchor(el, p); else tbAnchor(el, p);
}
$('dock').addEventListener('mouseover', e => {
  const b = e.target.closest('[data-tb]'); clearTimeout(tbHideT);
  if (!b) return;
  if (tbPopFor === b.dataset.tb) return;
  clearTimeout(tbPopT); tbPopT = setTimeout(() => tbShowPop(b.dataset.tb), $('tbpop').hidden ? 450 : 60);
  const hov = tbFind(b.dataset.tb); if (hov) tbJumpsFor(tbJumpId(hov));   // the menu's recent files, ready before a right-click
});
const tbLeave = () => { clearTimeout(tbPopT); tbHideT = setTimeout(() => { $('tbpop').hidden = true; tbPopFor = null; }, 300); };
$('dock').addEventListener('mouseleave', tbLeave);
$('tbpop').addEventListener('mouseenter', () => clearTimeout(tbHideT));
$('tbpop').addEventListener('mouseleave', tbLeave);
$('tbpop').addEventListener('click', e => {
  const x = e.target.closest('[data-hwx]'); if (x) { invoke('taskbar_close', { hwnd: +x.dataset.hwx }); return; }
  const r = e.target.closest('[data-hw]'); if (r) tbActivate({ hwnd: +r.dataset.hw }, false);
});
$('dock').addEventListener('mousedown', e => { if (e.button === 1) e.preventDefault(); });   // no autoscroll
$('dock').addEventListener('auxclick', e => { const b = e.target.closest('[data-tb]'); if (b && e.button === 1) tbClick(tbFind(b.dataset.tb), e); });
$('dock').onclick = e => { const b = e.target.closest('[data-tb]'); if (b) { const it = tbFind(b.dataset.tb); if (it) tbClick(it, e); } };
// the right-click menu, as Windows' taskbar has it: the app's recent files (Windows' jump list for it) at the
// top, then the app itself, pin, close - each with its icon. It opens at once: the recent files are fetched
// while the pointer rests on a button, so they are usually there already; Esc, a click elsewhere or leaving
// Orbis closes it, and the arrow keys move through it.
const TBM = {
  file: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 1.5h5.2L12.5 4.8v9.7h-8.5z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M9 1.7v3.3h3.3" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>',
  pin: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 1.8h4l-.6 4.4 2.4 2.3H4.2l2.4-2.3zM8 8.5v6" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" stroke-linecap="round"/></svg>',
  copy: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5" y="5" width="8.5" height="9" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M3 11V3a1.5 1.5 0 0 1 1.5-1.5H10" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>',
  close: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8m0-8-8 8" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>',
};
const tbJumps = new Map();                      // app id -> { at, p: Promise<[{name, path, args}]> }
const tbJumpId = it => it.folder || it.tool ? '' : (it.app && it.app.id) || (it.wins[0] && it.wins[0].aumid) || '';
function tbJumpsFor(id) {
  if (!id) return Promise.resolve([]);
  const c = tbJumps.get(id); if (c && Date.now() - c.at < 30000) return c.p;
  const p = invoke('jump_list', { appId: id }).catch(() => []);
  tbJumps.set(id, { at: Date.now(), p }); return p;
}
// [key, label, icon html]: the bottom part of the menu
function tbMenu(it) {
  const n = it.wins.length, out = [];
  if (!it.folder || n) out.push(['new', it.tool ? it.tool.newLabel || it.tool.name : it.folder ? 'New window' : tbName(it), it.folder ? TBM.file : tbIconHtml(it)]);
  if (it.app && !it.folder && !tbWinPin(it.app)) out.push(['pin', it.app.pinned ? 'Unpin from the bar' : 'Pin to the bar', TBM.pin]);   // Windows' pins: from Windows' taskbar
  if (it.folder) out.push(['copy', 'Copy the path', TBM.copy]);
  if (n) out.push(['close', n > 1 ? `Close all ${n} windows` : 'Close window', TBM.close]);
  return out;
}
const tbMenuHtml = (menu, jumps) => (jumps.length ? '<div class="tbmh">Recent</div>' + jumps.map((j, i) => `<button type="button" class="tbmj" data-tj="${i}" title="${esc(j.path)}"><i class="tbmi" data-ic="${esc(j.path)}">${TBM.file}</i><span dir="auto">${esc(j.name)}</span></button>`).join('') + '<i class="tbmsep"></i>' : '')
  + menu.map(([k, l, ic]) => `<button type="button" data-tm="${esc(k)}"><i class="tbmi">${ic || ''}</i><span dir="auto">${esc(l)}</span></button>`).join('');
// the recent files' own icons, once Windows has them
function tbMenuIcons(m) {
  const els = [...m.querySelectorAll('[data-ic]')], want = [...new Set(els.map(e => e.dataset.ic))].filter(k => !tbIcon.has(k));
  const put = () => els.forEach(e => { const u = tbIcon.get(e.dataset.ic); if (u) e.innerHTML = `<img src="${u}" alt="">`; });
  put();
  if (want.length) { want.forEach(k => tbIcon.set(k, '')); invoke('taskbar_icons', { keys: want }).then(r => { for (const k in r) tbIcon.set(k, r[k]); put(); }).catch(() => {}); }
}
let tbMenuJumps = [];
async function tbOpenMenu(b, it) {
  const m = $('tbmenu'), menu = tbMenu(it), id = tbJumpId(it), key = it.key;
  $('tbpop').hidden = true; tbPopFor = null;
  m.dataset.key = key; tbMenuJumps = [];
  m.innerHTML = tbMenuHtml(menu, []); m.hidden = false; tbAnchor(b, m);
  const j = await tbJumpsFor(id);
  if (m.hidden || m.dataset.key !== key || !j.length) return;
  tbMenuJumps = j; m.innerHTML = tbMenuHtml(menu, j); tbAnchor(b, m); tbMenuIcons(m);
}
$('dock').addEventListener('contextmenu', e => {
  const b = e.target.closest('[data-tb]'); if (!b) return; e.preventDefault();
  const it = tbFind(b.dataset.tb); if (it) tbOpenMenu(b, it);
});
$('tbmenu').addEventListener('click', e => {
  const m = $('tbmenu'), j = e.target.closest('[data-tj]');
  if (j) { const x = tbMenuJumps[+j.dataset.tj]; m.hidden = true; if (x) invoke('jump_open', { path: x.path, args: x.args }).catch(err => toast(String(err))); return; }
  const b = e.target.closest('[data-tm]'); if (!b) return;
  const it = tbFind(m.dataset.key); m.hidden = true; if (it) tbDo(it, b.dataset.tm);
});
// keys inside the menu: Esc closes it, the arrows move through it (Enter runs the one in focus)
function tbMenuKeys(e, m) {
  if (m.hidden) return false;
  if (e.key === 'Escape') { m.hidden = true; return true; }
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return false;
  const bs = [...m.querySelectorAll('button')], i = bs.indexOf(document.activeElement);
  const n = e.key === 'ArrowDown' ? (i + 1) % bs.length : (i <= 0 ? bs.length : i) - 1;
  if (bs[n]) bs[n].focus();
  return true;
}
addEventListener('keydown', e => { if (tbMenuKeys(e, $('tbmenu'))) { e.preventDefault(); e.stopImmediatePropagation(); } }, true);
addEventListener('blur', () => { $('tbmenu').hidden = true; });
function tbDo(it, k) {
  if (k === 'new') tbNew(it);
  else if (k === 'pin') togglePin(it.app);
  else if (k === 'close') it.wins.forEach(w => invoke('taskbar_close', { hwnd: w.hwnd }));
  else if (k === 'copy') navigator.clipboard.writeText(it.folder).then(() => toast('Path copied')).catch(() => {});
}
addEventListener('mousedown', e => { if (!e.target.closest('#tbmenu')) $('tbmenu').hidden = true; }, true);
// a window that wants attention shows it on its button only: the count or dot, and the button shakes
function tbSet(list) {
  tbWins = list || [];
  renderDock();
}
listen('taskbar', e => tbSet(e.payload));
invoke('taskbar_list').then(tbSet).catch(() => {});
async function togglePin(a) {
  try { await invoke('pin_app', { id: a.id, on: !a.pinned }); toast(a.pinned ? `Unpinned ${a.name}` : `Pinned ${a.name}`); await loadDock(); if (hasQuery()) runQuery($('q').value); }
  catch (e) { toast(String(e)); }
}
addEventListener('contextmenu', e => e.preventDefault());   // no browser menu anywhere in Orbis
// the bar's apps are the ones pinned to Windows' own taskbar, in its order (then any pinned in Orbis); when
// Windows' taskbar can't be read, Orbis's pins and the apps you use most, as before
async function loadDock() {
  try {
    const [list, n] = await invoke('bar_apps');
    if (list.length) { dockApps = list; tbWinPins = n; }
    else { dockApps = await invoke('apps_top', { n: 5 }); tbWinPins = 0; }
  } catch { return; }   // apps not read yet
  renderDock();
  ensureIcons(dockApps).then(renderDock);
}
setInterval(loadDock, 120000);                  // pinned or unpinned on Windows' taskbar since
// a bar longer than the window scrolls sideways with the wheel
$('dock').addEventListener('wheel', e => {
  const d = $('dock'); if (d.scrollWidth <= d.clientWidth + 1 || !e.deltaY) return;
  d.scrollLeft += e.deltaY; e.preventDefault();
}, { passive: false });
listen('icons-ready', () => { iconRaw.clear(); iconThemed.clear(); loadDock(); if (apps.length) ensureIcons(apps).then(renderResults); });
let st = null;
// the dot by the clock: green while the search-by-meaning helper is loaded (it unloads itself after
// two idle minutes), blinking while it searches, amber while it reads documents, grey when asleep
function renderNpu() {
  const el = $('npu'), s = st && st.sem, dev = setting('sem_device', 'auto');
  el.hidden = !setting('semantic', false) || !s || !s.available;
  if (el.hidden) return;
  const indexing = s.live, where = { NPU: 'the NPU', GPU: 'the Intel GPU', CPU: 'the processor' }[dev] || 'this PC';
  el.innerHTML = '<i></i>' + ({ NPU: 'NPU', GPU: 'GPU', CPU: 'CPU' }[dev] || 'AI');
  el.className = 'npu ' + (semState === 'busy' ? 'busy' : semState === 'ready' ? 'ready' : indexing ? 'indexing' : '');
  el.title = indexing ? `Reading documents on ${where}: ${num(s.done)} of ${num(s.of)}` : semState === 'ready' ? `Search by meaning is loaded on ${where}`
    : !semOn ? 'Search by meaning: no documents read yet' : 'Search by meaning is asleep. It wakes when you type.';
}
const row = (k, v) => `<div><span>${k}</span><b>${v}</b></div>`;
async function tickStats() {
  let s; try { s = await invoke('sys_stats'); } catch { return; }
  stats = s;
  cpuHist.push(s.cpu); if (cpuHist.length > 60) cpuHist.shift();
  if (saverOn) renderSaver();
  const docs = st && st.sem ? st.sem.files : 0;
  $('data').innerHTML = row('NODES', st ? num(st.items) : '—') + row('DOCS', docs ? num(docs) : '—') + row('APPS', st ? num(st.apps) : '—') + '<i></i>'
    + row('CPU', Math.round(s.cpu) + '%') + row('MEM', Math.round(s.mem_used / s.mem_total * 100) + '%')
    + s.drives.map(d => row(d.name, fmt(d.free) + ' free')).join('')
    + (s.battery != null ? row('PWR', s.battery + '%' + (s.charging ? ' AC' : '')) : '');
}
let cpuHist = [];
const hm = d => `${d.getHours() % 12 || 12}:${String(d.getMinutes()).padStart(2, '0')}`, ampm = d => d.getHours() < 12 ? 'AM' : 'PM';
function tickClock() {
  const d = new Date();
  $('clock').innerHTML = `${hm(d)}<small>${ampm(d)}</small>`;
  $('date').textContent = d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).replace(/,/g, '');
  if (saverOn) {
    $('svT').innerHTML = `${hm(d)}<small><em>${ampm(d)}</em>${String(d.getSeconds()).padStart(2, '0')}</small>`;
    $('svD').textContent = d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).replace(/,/g, '').replace(' ', ' · ');
  }
}
async function refreshStatus() {
  try { st = await invoke('status'); } catch { return st; }
  semOn = !!(setting('semantic', false) && st.sem && st.sem.available && st.sem.files > 0);
  renderPrefs();
  if (semState === 'ready' && !(st.sem && st.sem.helper) && Date.now() - semLastUse > 5000) semState = 'off';   // the helper unloaded itself
  renderNpu();
  $('pfiles').innerHTML = `<span>Files</span> ${num(st.items)}${st.building ? ' · re-scanning…' : ` · ${day(st.built_at)}`}`;
  const s = st.sem;
  $('auto').setAttribute('aria-pressed', String(!!st.autostart)); 
  const tq = setting('tray_start', false);
  $('ptray').setAttribute('aria-pressed', String(tq)); 
  $('ptray').disabled = !st.autostart; $('ptray').title = st.autostart ? 'When Windows starts Orbis, it waits in the tray instead of opening full screen' : 'Turn on Start with Windows first';
  $('pdocs').innerHTML = !s || !s.available ? '<span>Documents</span> not installed'
    : s.live ? `<span>Documents</span> reading ${num(s.done)} / ${num(s.of)}` : `<span>Documents</span> ${num(s.files)} · ${s.built ? day(s.built) : 'never'}`;
  return st;
}
setInterval(() => { if (!document.hidden) tickClock(); }, 5000);
setInterval(() => { if (!document.hidden) tickStats(); }, 3000);
setInterval(() => { if (!document.hidden) refreshStatus(); }, 15000);

// ---------------------------------------------------------------- window, popover, keys
let kiosk = true;
function renderWin() { $('win').textContent = kiosk ? 'WINDOW' : 'FULL SCREEN'; document.body.classList.toggle('windowed', !kiosk); fitCheck(); renderDock(); }
// full screen but the page is shorter or narrower than the screen (a black strip at the bottom): ask for a refit,
// three times in a row at most, then again after a pause. Checked on every resize, when Orbis comes back from the
// tray or the screen saver (no resize then: going full screen while hidden left the page at the old size), and
// every few seconds while full screen - the check is two numbers, so it costs nothing.
let fitTries = 0, fitT = 0, fitPause = 0;
function fitCheck() {
  clearTimeout(fitT);
  fitT = setTimeout(() => {
    if (!kiosk || document.hidden) return;
    if (Math.abs(innerHeight - screen.height) <= 2 && Math.abs(innerWidth - screen.width) <= 2) { fitTries = 0; return; }
    if (fitTries >= 3) { if (Date.now() < fitPause) return; fitTries = 0; }
    if (++fitTries >= 3) fitPause = Date.now() + 15000;
    invoke('refit_window').catch(() => {});
  }, 900);
}
addEventListener('resize', fitCheck);
addEventListener('focus', fitCheck);
document.addEventListener('visibilitychange', fitCheck);
setInterval(() => { if (kiosk && !document.hidden) fitCheck(); }, 4000);
$('wmin').onclick = () => invoke('win_minimize');
$('wmax').onclick = () => invoke('win_toggle_maximize');
// the maximise button shows restore while the window is maximized
const MAX_ICON = '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><rect x="2.1" y="2.1" width="7.8" height="7.8" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>', RESTORE_ICON = '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><rect x="2" y="3.8" width="6.2" height="6.2" rx="1.3" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M4 3.8V3a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1h-.8" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>';
async function maxIcon() {
  let m = false; try { m = await window.__TAURI__.window.getCurrentWindow().isMaximized(); } catch { return; }
  const b = $('wmax'); b.innerHTML = m ? RESTORE_ICON : MAX_ICON; b.title = m ? 'Restore' : 'Maximise'; b.setAttribute('aria-label', b.title);
}
addEventListener('resize', maxIcon); maxIcon();
$('wclose').onclick = () => invoke('win_hide');
// the tray menu changed a setting (or Rust has something to say)
listen('prefs-changed', () => refreshStatus());
listen('toast', e => toast(String(e.payload)));
async function toggleKiosk() {
  kiosk = await invoke('set_kiosk', { on: !kiosk });
  if (kiosk) { barsDue = Date.now() + 8000; setTimeout(() => renderDock(), 8100); }
  renderWin();
  // full screen with more screens connected: the first time with these screens, ask which ones to use
  if (kiosk) { try { const s = await invoke('screens'); if (s.list.length > 1 && !s.chosen) openScreens(false, s); } catch { /* one screen */ } }
}

// ---------------------------------------------------------------- screens
// F11 with more than one screen: the screens as they are arranged, the globe on this one, a click puts
// Orbis's panels on another. The choice is kept for this set of screens (F11 brings it back; a window
// is this screen only); a screen added or removed asks again. Palette menu → Screens… changes it.
let scr = null;
async function openScreens(manual, have) {
  try { scr = have || await invoke('screens'); } catch (e) { toast(String(e)); return; }
  if (scr.list.length < 2) { if (manual) toast('Only one screen is connected.'); return; }
  $('pop').hidden = true; $('gear').setAttribute('aria-expanded', 'false');
  renderScreens(); $('screens').hidden = false;
}
const dirOf = (s, m) => {
  const dx = s.x + s.w / 2 - (m.x + m.w / 2), dy = s.y + s.h / 2 - (m.y + m.h / 2);
  const h = Math.abs(dx) > m.w / 4 ? (dx < 0 ? 'left' : 'right') : '', v = Math.abs(dy) > m.h / 4 ? (dy < 0 ? 'above' : 'below') : '';
  return [v, h].filter(Boolean).join(' & ') || 'overlapping';
};
// the screens at their real size (millimetres, from each monitor), on the sides Windows has them: a
// 16" laptop with more pixels still looks smaller than a 27" monitor
function realLayout(L, main) {
  const gap = 14, boxes = L.map(s => ({ s, w: s.mm_w, h: s.mm_h, x: 0, y: 0 })), M = boxes.find(b => b.s === main);
  const kx = M.w / main.w, ky = M.h / main.h;                 // along a shared edge, offsets in the main screen's scale
  const side = s => s.x + s.w <= main.x ? 'left' : s.x >= main.x + main.w ? 'right' : s.y + s.h <= main.y ? 'above' : s.y >= main.y + main.h ? 'below' : 'over';
  const placed = { left: [], right: [], above: [], below: [], over: [] };
  const near = s => Math.max(main.x - (s.x + s.w), s.x - (main.x + main.w), main.y - (s.y + s.h), s.y - (main.y + main.h));
  for (const b of boxes.filter(b => b !== M).sort((a, c) => near(a.s) - near(c.s))) {
    const d = side(b.s), row = placed[d];
    if (d === 'left' || d === 'right' || d === 'over') {
      b.y = (b.s.y - main.y) * ky;
      // further out than a screen already on this side (and beside it, not above or below it): go past it
      const past = row.filter(o => b.s.y < o.s.y + o.s.h && b.s.y + b.s.h > o.s.y);
      const edge = d === 'left' ? Math.min(0, ...past.map(o => o.x)) : Math.max(M.w, ...past.map(o => o.x + o.w));
      b.x = d === 'left' ? edge - gap - b.w : edge + gap;
    } else {
      b.x = (b.s.x - main.x) * kx;
      const past = row.filter(o => b.s.x < o.s.x + o.s.w && b.s.x + b.s.w > o.s.x);
      const edge = d === 'above' ? Math.min(0, ...past.map(o => o.y)) : Math.max(M.h, ...past.map(o => o.y + o.h));
      b.y = d === 'above' ? edge - gap - b.h : edge + gap;
    }
    row.push(b);
  }
  return boxes;
}
const inches = s => `${s.exact ? '' : '≈'}${Math.round(Math.hypot(s.mm_w, s.mm_h) / 25.4)}"`;
function renderScreens() {
  const L = scr.list, main = L.find(s => s.main) || L[0], boxes = realLayout(L, main);
  const minX = Math.min(...boxes.map(b => b.x)), minY = Math.min(...boxes.map(b => b.y));
  const spanX = Math.max(...boxes.map(b => b.x + b.w)) - minX, spanY = Math.max(...boxes.map(b => b.y + b.h)) - minY;
  const k = Math.min(600 / spanX, 250 / spanY), on = L.filter(s => !s.main && s.on).length;
  $('screensbox').innerHTML = `<h1 id="scrT">SCREENS</h1>
    <p class="lead">${L.length} screens are connected, drawn at their real size on the sides Windows has them. The globe stays on this screen; click another one to put Orbis's panels there (a preview of what you point at, today, health, news). Orbis remembers this for these screens: F11 brings it back, and in a window it is this screen only.</p>
    <div class="scrmap" style="width:${Math.round(spanX * k)}px;height:${Math.round(spanY * k)}px">${boxes.map(b => {
      const s = b.s, i = L.indexOf(s), cls = s.main ? 'main' : s.on ? 'on' : '';
      return `<button type="button" class="scr ${cls}" data-scr="${i}" style="left:${Math.round((b.x - minX) * k)}px;top:${Math.round((b.y - minY) * k)}px;width:${Math.round(b.w * k)}px;height:${Math.round(b.h * k)}px"${s.main ? ' disabled' : ` aria-pressed="${s.on}"`}>
        <b>${s.main ? 'GLOBE' : s.on ? 'PANELS' : 'OFF'}</b><span>${inches(s)} · ${s.w}×${s.h}${s.scale !== 1 ? ' · ' + Math.round(s.scale * 100) + '%' : ''}</span><small>${s.main ? 'this screen' : dirOf(s, main) + (s.h > s.w ? ' · portrait' : '')}</small></button>`;
    }).join('')}</div>
    <p class="scrsum">${on ? `Orbis on ${on + 1} of ${L.length} screens. Click a screen again to turn it off.` : 'Orbis on this screen only. Click a screen to add it.'}</p>
    <div class="acts2"><button type="button" data-scrset="none">THIS SCREEN ONLY</button><button type="button" data-scrset="all">ALL SCREENS</button><button type="button" class="pri" data-scrdone>DONE</button></div>`;
}
async function setScreens(ids) {
  try { await invoke('set_screens', { on: ids }); scr = await invoke('screens'); } catch (e) { toast(String(e)); return; }
  renderScreens();
}
async function closeScreens() {
  if (scr && !scr.chosen) await setScreens(scr.list.filter(s => s.on && !s.main).map(s => s.id));   // closed without a click: this screen only, and don't ask again
  $('screens').hidden = true; $('q').focus();
}
$('screens').addEventListener('click', e => {
  const b = e.target.closest('[data-scr]');
  if (b && scr) { const s = scr.list[+b.dataset.scr]; if (s.main) return; setScreens(scr.list.filter(x => !x.main && (x === s ? !x.on : x.on)).map(x => x.id)); return; }
  const all = e.target.closest('[data-scrset]');
  if (all && scr) { setScreens(all.dataset.scrset === 'all' ? scr.list.filter(x => !x.main).map(x => x.id) : []); return; }
  if (e.target.closest('[data-scrdone]') || e.target === $('screens')) closeScreens();
});
listen('screens-ask', () => { if ($('screens').hidden) openScreens(false); });
// while other screens show Orbis, they have the stats and the apps: this screen keeps the globe and search
listen('others', e => document.body.classList.toggle('others', !!e.payload));
listen('apps-changed', () => loadDock());
$('win').onclick = toggleKiosk;
$('exit').onclick = () => invoke('quit_app');
$('gear').onclick = e => { e.stopPropagation(); const p = $('pop'); p.hidden = !p.hidden; $('gear').setAttribute('aria-expanded', String(!p.hidden)); if (!p.hidden) { refreshStatus(); loadTextInfo(); loadArcInfo(); loadFaceInfo(); } };
document.addEventListener('pointerdown', e => { if (!$('pop').hidden && !e.target.closest('#pop,#gear')) { $('pop').hidden = true; $('gear').setAttribute('aria-expanded', 'false'); } });
$('auto').onclick = async () => {
  try { const on = await invoke('set_autostart', { on: !(st && st.autostart) }); if (st) st.autostart = on; refreshStatus(); toast(on ? 'Orbis will open when Windows starts' : 'Orbis no longer opens with Windows'); }
  catch (e) { toast(String(e)); }
};
$('pop').addEventListener('click', async e => {
  const b = e.target.closest('[data-cmd]'); if (!b) return;
  try { await invoke(b.dataset.cmd); toast(b.dataset.cmd === 'rebuild' ? 'Re-scanning drives in the background' : 'Reading documents in the background'); setTimeout(refreshStatus, 1500); }
  catch (err) { toast(String(err)); }
});

$('q').addEventListener('input', e => {
  const v = e.target.value; $('clr').hidden = !v; clearTimeout(deb); listMode = false; if (qlOn) closeQuick(); if (ttMode && v.trim()) leaveTravel();
  if (!v.trim()) { resetAll(); return; }
  if (!/^\s*[=>]/.test(v)) warmSem();
  deb = setTimeout(() => runQuery(v), 110);
});
$('q').addEventListener('keydown', e => {
  const n = rows.length;
  const plain = h => !!(h.node || h.path);
  if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && n) listMode = true;
  if (e.key === ' ' && n && (listMode || qlOn) && canQuick(rows[cursor])) { e.preventDefault(); toggleQuick(); return; }
  if (e.key === 'ArrowDown' && n) { e.preventDefault(); cursor = (cursor + 1) % n; armed = null; hl = plain(rows[cursor]) ? rows[cursor] : null; litVer++; renderResults(); }
  else if (e.key === 'ArrowUp' && n) { e.preventDefault(); cursor = (cursor - 1 + n) % n; armed = null; hl = plain(rows[cursor]) ? rows[cursor] : null; litVer++; renderResults(); }
  else if (e.key === 'Enter' && n) {
    e.preventDefault(); const h = rows[cursor]; if (h) actOn(h);
  }
});
$('clr').onclick = () => { resetAll(); $('q').focus(); };
// type anywhere: after a click on a button, an app or the map, letters, digits and symbols still go
// to the search box (and ↑ ↓ Enter still move through the results). Other text fields, the setup
// screen and the screen saver keep their keys.
addEventListener('keydown', e => {
  const q = $('q'), t = document.activeElement;
  if (saverOn || e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey || e.isComposing || t === q || q.disabled || !$('wiz').hidden || !$('scope').hidden || !$('reclaim').hidden || !$('wsd').hidden || !$('screens').hidden || !$('keysd').hidden || !$('peopled').hidden) return;
  if (t && (t.isContentEditable || /^(TEXTAREA|SELECT)$/.test(t.tagName) || (t.tagName === 'INPUT' && !/^(checkbox|radio|button|submit)$/.test(t.type)))) return;
  if (e.key.length === 1 || e.key === 'Backspace') {
    e.preventDefault();
    if (!$('pop').hidden) { $('pop').hidden = true; $('gear').setAttribute('aria-expanded', 'false'); }
    q.focus();
    q.value = e.key === 'Backspace' ? q.value.slice(0, -1) : q.value + e.key;
    q.setSelectionRange(q.value.length, q.value.length);
    q.dispatchEvent(new Event('input'));
  } else if (/^(ArrowDown|ArrowUp|Enter)$/.test(e.key) && (hasQuery() || ttMode) && !(e.key === 'Enter' && t && t.tagName === 'BUTTON')) {
    e.preventDefault(); q.focus(); q.dispatchEvent(new KeyboardEvent('keydown', { key: e.key, bubbles: true }));
  }
});
addEventListener('keydown', e => {
  if (e.key === 'Escape' && !$('keysd').hidden) { toggleKeys(false); return; }
  if (e.key === 'Escape' && !$('screens').hidden) { closeScreens(); return; }
  if (e.key === 'Escape' && (voice.state === 'listening' || voice.state === 'thinking')) { voiceIdle(); return; }
  if (e.key === 'Escape' && qlOn) { closeQuick(); return; }
  if (e.key === 'Escape' && ttMode && !sel) { leaveTravel(); return; }
  if (e.key === 'Escape') { if (!$('pop').hidden) $('pop').hidden = true; else if (sel && hasQuery()) unselect(); else if (hasQuery() || sel) resetAll(); }
  if (e.key === 'F11') { e.preventDefault(); if (e.shiftKey) openScreens(true); else toggleKiosk(); }
  if (e.key === 'F1') { e.preventDefault(); toggleKeys(); }
  if (e.ctrlKey && e.key.toLowerCase() === 'k') { e.preventDefault(); $('q').focus(); $('q').select(); }
  if (e.ctrlKey && e.key.toLowerCase() === 'q') { e.preventDefault(); invoke('quit_app'); }
  if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'c') copyFile(e);
});
// Ctrl+C on a result copies the file itself, as Explorer does: paste it in Explorer, an email or a chat. Text you
// have selected (in the search box or a preview) is copied as text, as usual.
async function copyFile(e) {
  const t = document.activeElement, typed = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA') && t.selectionStart !== t.selectionEnd;
  if (typed || String(getSelection()).trim()) return;
  const h = selHit || (hasQuery() ? rows[cursor] : null);
  if (!h || !(h.node || h.path) || h.app || h.web || h.cmd || (typeof isG === 'function' && isG(h)) || h.kind === K.ROOT || h.kind === K.DRIVE) return;
  e.preventDefault();
  let path = hitPath(h);
  try {
    if (inArc(path)) path = await invoke('inside_path', { path });   // a file inside an archive: a copy taken out of it
    await invoke('fs_clip_set', { paths: [path], cut: false });
    toast(`Copied ${h.name || fileName(path)} · paste it anywhere`);
  } catch (err) { toast(String(err)); }
}

// ---------------------------------------------------------------- pointer
let drag = null, lastInput = performance.now(), pickAt = null;
['pointermove', 'keydown', 'wheel', 'pointerdown'].forEach(ev => addEventListener(ev, () => { lastInput = performance.now(); }, { passive: true }));
fx.addEventListener('pointerdown', e => { drag = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y, yaw: cam.yaw, pitch: cam.pitch, m: 0 }; fx.setPointerCapture(e.pointerId); fx.classList.add('grab'); view.to = null; });
fx.addEventListener('pointermove', e => {
  if (drag) {
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y; drag.m = Math.max(drag.m, Math.abs(dx) + Math.abs(dy));
    if (cam.fold > .5) { cam.yaw = drag.yaw - dx * .006; cam.pitch = Math.max(-1.2, Math.min(1.2, drag.pitch + dy * .006)); }   // spin the globe
    else { view.x = drag.vx - dx / view.s; view.y = drag.vy - dy / view.s; }                                                      // pan the map
    return;
  }
  pickAt = { x: e.clientX, y: e.clientY };
});
fx.addEventListener('pointerup', e => {
  fx.classList.remove('grab'); const moved = drag && drag.m > 5; drag = null; if (moved) return;
  const n = pick(e.clientX, e.clientY);
  if (n && n.kind !== K.ROOT) { const h = [...nameHits, ...semHits].find(x => x.node === n); select(h || { node: n, chain: chainOf(n), name: n.name, kind: n.kind }); return; }
  if (sel) { if (hasQuery()) unselect(); else resetAll(); }
});
fx.addEventListener('pointerleave', () => { hover = null; pickAt = null; });
fx.addEventListener('dblclick', e => { const n = pick(e.clientX, e.clientY); if (n && n.kind !== K.ROOT) act('open_item', { node: n }); });
fx.addEventListener('wheel', e => e.preventDefault(), { passive: false });   // no zooming: the view frames itself
function pick(mx, my) {
  let b = null, bd = 1e9;
  for (const n of G.values()) { const d = Math.hypot(n.px - mx, n.py - my); if (d < 10 && d < bd) { bd = d; b = n; } }
  return b;
}

// ---------------------------------------------------------------- the globe: always moving until you search
// With nothing searched or picked, the map is a globe that turns on its own - speeding up, slowing
// down, reversing at random - while its shells turn against each other and the globe nods. A search
// (or clicking a folder) unfolds it into the flat 2D map; clearing the search folds it back up.
const drift = { on: false, rate: 0, rateTo: 0, yawRate: 0, yawTo: 0, pitchTo: .3, next: 0 };
const pickRate = () => (Math.random() < .5 ? -1 : 1) * (.04 + Math.random() * .1);
function startDrift() {
  if (drift.on || reduce) return;
  Object.assign(drift, { on: true, rate: 0, rateTo: pickRate(), yawRate: 0, yawTo: pickRate() * .6, next: 0 });
  fitGlobe();
}
function stopDrift() {
  if (!drift.on) return;
  drift.on = false;
}
function stepCamera(dt) {
  const ease = r => 1 - Math.exp(-dt * r), toward = (v, to, max) => v + Math.sign(to - v) * Math.min(Math.abs(to - v), max);
  const target = drift.on ? 1 : 0;
  cam.fold += (target - cam.fold) * ease(drift.on ? 1.4 : 3.5);
  if (Math.abs(cam.fold - target) < 1e-3) cam.fold = target;
  if (!drift.on) return;
  drift.rate = toward(drift.rate, drift.rateTo, dt * .04); drift.yawRate = toward(drift.yawRate, drift.yawTo, dt * .03);
  cam.spin += drift.rate * dt; cam.yaw += drift.yawRate * dt;
  if (Math.random() < dt * .05) drift.rateTo = pickRate();
  if (Math.random() < dt * .04) drift.yawTo = pickRate() * .6;
  if (T > drift.next) { drift.pitchTo = -.2 + Math.random() * .8; drift.next = T + 7 + Math.random() * 8; }
  cam.pitch += (drift.pitchTo - cam.pitch) * ease(.35);
}

// ---------------------------------------------------------------- drawing helpers
const sub = h => h.src === 'sem' ? `MATCH ${h.pct}%` : h.folder && h.folder.kind !== K.ROOT ? `IN ${h.folder.name}`.toUpperCase().slice(0, 40) : '';
const clamp01 = v => Math.max(0, Math.min(1, v));
const easeOut = t => 1 - Math.pow(1 - clamp01(t), 3);
function textOut(t, x, y, fill) { g.lineWidth = 4; g.strokeStyle = theme.bg; g.strokeText(t, x, y); g.fillStyle = fill; g.fillText(t, x, y); }
function label(n, title, subline, subColor, placed, force, alpha = 1) {
  const r = region(), cxs = W / 2 + C.ox;
  const name = title.length > 40 ? title.slice(0, 39) + '…' : title;
  g.font = '500 12.5px "Cascadia Mono",Consolas,monospace'; g.letterSpacing = '0px'; const w1 = g.measureText(name).width;
  g.font = '600 9.5px Bahnschrift,"Segoe UI",sans-serif'; g.letterSpacing = '1.5px'; const w2 = subline ? g.measureText(subline).width : 0;
  const w = Math.max(w1, w2);
  let right = n.px >= cxs;
  if (right && n.px + 14 + w > r.r) right = false; else if (!right && n.px - 14 - w < r.l) right = true;
  const x = right ? n.px + 14 : n.px - 14 - w, box = { x, y: n.py - 17, w, h: subline ? 32 : 20 };
  if (!force && placed.some(b => box.x < b.x + b.w && b.x < box.x + box.w && box.y < b.y + b.h && b.y < box.y + box.h)) return;
  placed.push(box);
  g.globalAlpha = alpha; g.textAlign = right ? 'left' : 'right'; g.lineJoin = 'round'; const tx = right ? n.px + 14 : n.px - 14;
  g.font = '500 12.5px "Cascadia Mono",Consolas,monospace'; g.letterSpacing = '0px'; textOut(name, tx, n.py + (subline ? -2 : 4), theme.lit);
  if (subline) { g.font = '600 9.5px Bahnschrift,"Segoe UI",sans-serif'; g.letterSpacing = '1.5px'; textOut(subline, tx, n.py + 11, subColor || theme.acc); }
  g.textAlign = 'left'; g.letterSpacing = '0px'; g.globalAlpha = 1;
}

// ---------------------------------------------------------------- the frame
let last = performance.now(), T = 0, lastDraw = 0, running = false;
const onBattery = () => !!(stats && stats.battery != null && !stats.charging);
let introT0 = -99, grow = { t0: -99 }, litKey = '', litFromHover = false, stats = null;
// live activity: Windows reports every change on your drives; the folder it happened in pulses in
// the heat colour
let pathIndex = new Map(), pulses = [];
function buildPathIndex() { pathIndex = new Map(); for (const n of G.values()) if (n.base && n.kind !== K.ROOT) pathIndex.set(pathOf(chainOf(n)).toLowerCase(), n); }
listen('fs-activity', e => {
  if (document.hidden || !pathIndex.size) return;
  const now = Date.now() / 1000; let hit = 0;
  for (const dir of e.payload) {
    const n = nodeAt(dir);
    if (!n || n.lastPulse > T - .8) continue;
    n.recent = now; n.lastPulse = T; hit++;
    if (pulses.length < 40) pulses.push({ n, t0: T });
  }
  if (hit) computeHeat();
});
// what is being done: a copy or a move is a beam from the folder the files come from to the one they go
// to, the files streaming along it; a delete is a red ring closing in where it happens, new files a green
// ripple. Each lasts while the operation goes on and fades 2.5 s after its last file.
let beams = [];
const BEAM_LIFE = 2.5;
// the nearest folder on the map, or at least its drive (a folder made after the last scan has no point yet)
const nodeAt = dir => { let p = (dir || '').toLowerCase(), n = null; while (p.length > 2 && !(n = pathIndex.get(p))) { const k = p.lastIndexOf('\\'); if (k < 0) break; p = p.slice(0, k); } return n || pathIndex.get(p.slice(0, 2) + '\\') || null; };
listen('fs-flow', e => {
  if (document.hidden || !pathIndex.size) return;
  for (const f of e.payload) {
    const a = f.from ? nodeAt(f.from) : null, b = f.to ? nodeAt(f.to) : null;
    if (!a && !b) continue;
    const pair = f.op === 'copy' || f.op === 'move';
    if (pair && (!a || !b || a === b)) continue;          // both ends in one place on the map: the pulse shows it
    const key = f.op + '|' + (a ? a.id : '') + '|' + (b ? b.id : '');
    let bm = beams.find(x => x.key === key);
    if (!bm) { if (beams.length >= 24) beams.shift(); bm = { key, op: f.op, a, b, n: 0, t0: T, ph: Math.random(), drive: (f.to || '').slice(0, 2).toUpperCase() }; beams.push(bm); }
    if (T - bm.last > BEAM_LIFE) bm.t0 = T;   // lit again
    bm.n += f.n; bm.last = T;
  }
});
// a big file says nothing while it is written (Windows reports its size when it closes): while its drive is
// being written, the latest operation into that drive is still the one going on
const LIVE_FOR = 120;
listen('fs-io', e => {
  for (const d of (e.payload || []).filter(x => x.rate > 1024 * 1024)) {
    const b = beams.filter(x => x.drive === d.drive.toUpperCase() && x.op !== 'delete' && T - x.last < LIVE_FOR).sort((p, q) => q.last - p.last)[0];
    if (b) { if (T - b.last > BEAM_LIFE) b.t0 = T; b.last = T; }
  }
});
// where a beam ends: the folder's point on the map, or for a whole drive its mark on the orb's ring (the
// drive points sit under the orb, out of sight)
function beamEnd(n) {
  if (n.kind === K.DRIVE && stats) {
    const i = stats.drives.slice(0, 4).findIndex(d => d.name.toLowerCase() === n.name.toLowerCase()), at = driveLabels()[i];
    if (at) return { x: at.x, y: at.y, v: 1 };
  }
  return { x: n.px, y: n.py, v: facing(n) };
}
function drawBeams(shown) {
  beams = beams.filter(b => T - b.last < LIVE_FOR);           // kept a while: its drive may still be writing
  if (!beams.some(b => T - b.last < BEAM_LIFE)) return;
  const col = { copy: theme.acc, move: theme.lit, delete: '#ff6b6b', new: '#7dffb0' };
  g.save(); g.lineCap = 'round';
  g.font = '600 9.5px Bahnschrift,"Segoe UI",sans-serif'; g.letterSpacing = '1.4px'; g.textBaseline = 'middle';
  for (const b of beams) {
    if (T - b.last >= BEAM_LIFE) continue;
    const life = Math.min(1, (T - b.t0) / .35) * Math.min(1, (BEAM_LIFE - (T - b.last)) / 1.2), c = col[b.op] || theme.acc;
    const label = `${b.op.toUpperCase()} · ${num(b.n)}`;
    if (b.a && b.b) {
      const A = beamEnd(b.a), B = beamEnd(b.b), v = Math.max(A.v, B.v); if (v <= 0) continue;
      const [x0, y0, x1, y1] = [A.x, A.y, B.x, B.y], d = Math.hypot(x1 - x0, y1 - y0); if (d < 4) continue;
      const cx = (x0 + x1) / 2 - (y1 - y0) * .22, cy = (y0 + y1) / 2 + (x1 - x0) * .22;   // a gentle arc
      const at = s => [(1 - s) * (1 - s) * x0 + 2 * (1 - s) * s * cx + s * s * x1, (1 - s) * (1 - s) * y0 + 2 * (1 - s) * s * cy + s * s * y1];
      // the nerve: a glowing line, its ends lit
      if (!theme.light) g.globalCompositeOperation = 'lighter';
      g.shadowColor = c; g.shadowBlur = lite() ? 0 : 10;
      g.globalAlpha = .55 * life * v; g.strokeStyle = c; g.lineWidth = 2;
      g.beginPath(); g.moveTo(x0, y0); g.quadraticCurveTo(cx, cy, x1, y1); g.stroke();
      g.fillStyle = c;
      for (const [x, y] of [[x0, y0], [x1, y1]]) { g.globalAlpha = .7 * life * v; g.beginPath(); g.arc(x, y, 3.2, 0, 6.3); g.fill(); }
      // the files on their way: more of them the busier it is
      const k = lite() ? 4 : Math.min(12, 5 + Math.floor(Math.log2(1 + b.n))), speed = .5;
      g.shadowBlur = lite() ? 0 : 14;
      for (let i = 0; i < k; i++) {
        const s = ((T * speed + i / k + b.ph) % 1), [x, y] = at(s);
        g.globalAlpha = life * v * Math.sin(Math.PI * s);
        g.beginPath(); g.arc(x, y, 2.4 + 1.6 * Math.sin(Math.PI * s), 0, 6.3); g.fill();
      }
      g.shadowBlur = 0; g.globalCompositeOperation = 'source-over';
      const [lx, ly] = at(.5);
      g.globalAlpha = .85 * life * v; g.fillText(label, lx + 8, ly);
    } else {
      const n = b.a || b.b, E = beamEnd(n), v = E.v; if (v <= 0 || (n.kind !== K.DRIVE && !shown(n))) continue;
      const k = ((T - b.t0) % 1.4) / 1.4, r = b.op === 'delete' ? 26 - k * 20 : 6 + k * 22;   // delete closes in, new spreads out
      g.globalAlpha = life * v * (b.op === 'delete' ? .4 + .6 * k : 1 - k); g.strokeStyle = c; g.lineWidth = 2;
      g.beginPath(); g.arc(E.x, E.y, r, 0, 6.3); g.stroke();
      g.globalAlpha = .85 * life * v; g.fillStyle = c; g.fillText(label, E.x + 14, E.y - 14);
    }
  }
  g.restore();
}
// landmarks: faint names for the drives, the biggest top folders and your biggest projects, on the
// near side of the globe
let landmarks = [];
function pickLandmarks() {
  const nodes = [...G.values()].filter(n => n.base), top = (list, k) => list.sort((a, b) => b.count - a.count).slice(0, k);
  landmarks = [
    ...nodes.filter(n => n.kind === K.DRIVE),
    ...top(nodes.filter(n => n.depth === 2 && !SYSTEM_TOP.test(n.name)), 6),
    ...top(nodes.filter(n => n.depth === 3 && !SYSTEM_TOP.test((parentOf(n) || {}).name || '')), 8),
  ];
}

// the core: soft light, three rings of data blocks turning at their own pace, ticks, and the drive arcs
const RINGS = [{ r: .5, n: 40, w: .085, sp: .06 }, { r: .68, n: 64, w: .06, sp: -.035 }, { r: .84, n: 90, w: .045, sp: .02 }]
  .map((q, ri) => ({ ...q, segs: Array.from({ length: q.n }, (_, k) => ({ a: k / q.n * Math.PI * 2, span: Math.PI * 2 / q.n * (.35 + hash(k, ri + 7) * .45), on: hash(k, ri + 3) > .22, lv: Math.floor(hash(k, ri + 11) * 3) })) }));
// the core: big on the flat map, a little smaller at the heart of the globe
const coreSize = () => { const disk = Math.max(60, Math.min(170, 125 * view.s)), globe = Math.max(70, Math.min(200, 120 * view.s)); return disk + (globe - disk) * cam.fold; };
// Once the core has assembled, each ring of data blocks (and the tick ring) is a picture drawn once
// per theme and only rotated each frame - a few image copies instead of ~170 arcs every frame.
const SPR_B = 200;
let coreSprites = null, coreSpritesKey = '';
function getCoreSprites() {
  const key = themeKey + '|' + DPR;
  if (coreSpritesKey === key) return coreSprites;
  const acc = rgbOf(theme.acc), b = SPR_B, size = Math.ceil(b * 2.4), px = Math.ceil(size * DPR);
  const mk = draw => { const c = document.createElement('canvas'); c.width = c.height = px; const x = c.getContext('2d'); x.setTransform(DPR, 0, 0, DPR, px / 2, px / 2); draw(x); return c; };
  const rings = RINGS.map(ring => mk(x => {
    x.lineWidth = b * ring.w; const rr = b * ring.r;
    for (const lv of [0, 1, 2]) {
      x.beginPath();
      for (const sg of ring.segs) { if (!sg.on || sg.lv !== lv) continue; x.moveTo(Math.cos(sg.a) * rr, Math.sin(sg.a) * rr); x.arc(0, 0, rr, sg.a, sg.a + sg.span); }
      x.strokeStyle = `rgba(${acc},${[.36, .58, .8][lv]})`; x.stroke();
    }
  }));
  const ticks = mk(x => {
    x.beginPath();
    for (let i = 0; i < 120; i++) { const a = i / 120 * Math.PI * 2, r0 = b * .95, r1 = r0 + (i % 6 ? 4 : 9); x.moveTo(Math.cos(a) * r0, Math.sin(a) * r0); x.lineTo(Math.cos(a) * r1, Math.sin(a) * r1); }
    x.strokeStyle = `rgba(${acc},.4)`; x.lineWidth = 1; x.stroke();
    x.setLineDash([2, 6]); x.beginPath(); x.arc(0, 0, b * 1.12, 0, 6.3); x.strokeStyle = `rgba(${acc},.3)`; x.stroke();
  });
  coreSprites = { rings, ticks, size }; coreSpritesKey = key;
  return coreSprites;
}
function drawCore(t, intro) {
  const b = coreSize(), acc = rgbOf(theme.acc), lit = rgbOf(theme.lit), tt = reduce ? 0 : t;
  corePlane();
  const fog = g.createRadialGradient(0, 0, 0, 0, 0, b * .45);
  fog.addColorStop(0, `rgba(${lit},${(theme.light ? .25 : .5) * easeOut(intro / .4)})`); fog.addColorStop(1, `rgba(${lit},0)`);
  g.fillStyle = fog; g.beginPath(); g.arc(0, 0, b * .45, 0, 6.3); g.fill();
  if (intro >= 1.1) {                                      // assembled: rotate the pictures
    const sp = getCoreSprites(), S = sp.size * b / SPR_B;
    RINGS.forEach((ring, i) => { g.save(); g.rotate(tt * ring.sp); g.drawImage(sp.rings[i], -S / 2, -S / 2, S, S); g.restore(); });
    g.save(); g.rotate(-tt * .01); g.drawImage(sp.ticks, -S / 2, -S / 2, S, S); g.restore();
  } else RINGS.forEach((ring, i) => {
    const e = easeOut((intro - .15 - i * .15) / .55); if (e <= 0) return;
    g.lineWidth = b * ring.w;
    const rr = b * ring.r * (.4 + .6 * e), turn = tt * ring.sp + (1 - e) * (i % 2 ? -1.2 : 1.2);
    for (const lv of [0, 1, 2]) {                       // three brightness levels, one path each
      g.beginPath();
      for (const sgm of ring.segs) {
        if (!sgm.on || sgm.lv !== lv) continue;
        const a = sgm.a + turn; g.moveTo(Math.cos(a) * rr, Math.sin(a) * rr); g.arc(0, 0, rr, a, a + sgm.span);
      }
      g.strokeStyle = `rgba(${acc},${[.36, .58, .8][lv] * e})`; g.stroke();
    }
  });
  const et = easeOut((intro - .55) / .5);
  if (et > 0 && intro < 1.1) {                             // the tick ring fading in during the startup
    g.beginPath();
    for (let i = 0; i < 120; i++) { const a = i / 120 * Math.PI * 2 - tt * .01, r0 = b * .95, r1 = r0 + (i % 6 ? 4 : 9); g.moveTo(Math.cos(a) * r0, Math.sin(a) * r0); g.lineTo(Math.cos(a) * r1, Math.sin(a) * r1); }
    g.strokeStyle = `rgba(${acc},${.4 * et})`; g.lineWidth = 1; g.stroke();
    g.setLineDash([2, 6]); g.beginPath(); g.arc(0, 0, b * 1.12, 0, 6.3); g.strokeStyle = `rgba(${acc},${.3 * et})`; g.stroke(); g.setLineDash([]);
  }
  drawDriveArcs(b, easeOut((intro - .75) / .7));
  drawVoice(b);
  g.beginPath(); g.arc(0, 0, b * .2, 0, 6.3); g.strokeStyle = `rgba(${lit},${.85 * easeOut(intro / .3)})`; g.lineWidth = 1.2; g.stroke();
  flat();
  const c = { px: W / 2 + C.ox, py: H / 2 + C.oy };
  const flash = intro < .5 ? 1 + (1 - intro / .5) * 3 : 1;
  g.drawImage(sprites.lit, c.px - 16 * flash, c.py - 16 * flash, 32 * flash, 32 * flash);
  g.fillStyle = theme.lit; g.beginPath(); g.arc(c.px, c.py, 4.5, 0, 6.3); g.fill();
}
// C: across the top of the core, D: across the bottom; the bright part is how full each drive is
// where the drive labels around the core sit on screen (centre x/y, width), so other labels keep clear
function driveLabels() {
  if (!stats) return [];
  const drives = stats.drives.slice(0, 4), rr = coreSize() * 1.3 + 17, cx = W / 2 + C.ox, cy = H / 2 + C.oy;
  const centers = drives.length === 1 ? [-Math.PI / 2] : drives.map((_, i) => -Math.PI / 2 + i * Math.PI * 2 / drives.length);
  g.font = '600 9.5px Bahnschrift,"Segoe UI",sans-serif'; g.letterSpacing = '1.2px';
  const out = drives.map((d, i) => ({ x: cx + Math.cos(centers[i]) * rr, y: cy + Math.sin(centers[i]) * rr, w: g.measureText(`${d.name} 100%`).width + 16 }));
  g.letterSpacing = '0px';
  return out;
}
function drawDriveArcs(b, e) {
  if (!stats || e <= 0) return;
  const drives = stats.drives.slice(0, 4), span = Math.PI * .72, r = b * 1.3;
  const centers = drives.length === 1 ? [-Math.PI / 2] : drives.map((_, i) => -Math.PI / 2 + i * Math.PI * 2 / drives.length);
  drives.forEach((d, i) => {
    const used = 1 - d.free / d.total, a0 = centers[i] - span / 2, full = used > .9;
    g.lineWidth = 3; g.lineCap = 'butt';
    g.strokeStyle = `rgba(${rgbOf(theme.acc)},.14)`; g.beginPath(); g.arc(0, 0, r, a0, a0 + span * e); g.stroke();
    g.strokeStyle = full ? '#ff6b6b' : theme.acc; g.beginPath(); g.arc(0, 0, r, a0, a0 + span * used * e); g.stroke();
    // label just outside the middle of the arc, kept upright
    const lx = Math.cos(centers[i]) * (r + 17), ly = Math.sin(centers[i]) * (r + 17);
    g.save(); g.translate(lx, ly); const m = g.getTransform(); g.setTransform(DPR, 0, 0, DPR, m.e, m.f);
    g.globalAlpha = e; g.font = '600 9.5px Bahnschrift,"Segoe UI",sans-serif'; g.letterSpacing = '1.2px'; g.textAlign = 'center';
    const txt = `${d.name} ${Math.round(used * 100)}%`;
    g.lineWidth = 3; g.lineJoin = 'round'; g.strokeStyle = theme.bg; g.strokeText(txt, 0, 3);
    g.fillStyle = full ? '#ff8a8a' : theme.dim; g.fillText(txt, 0, 3);
    g.restore(); g.letterSpacing = '0px'; g.globalAlpha = 1;
  });
}

// ---------------------------------------------------------------- WebGL layer: the web and the dots
// A thousand-plus hairlines are nearly free for the GPU but costly for a 2D canvas, so the plexus is
// drawn with WebGL. Each vertex carries its flat and its globe place; the shader folds, turns the
// shells and applies perspective exactly like project(). The 2D canvas above keeps the core, glows,
// lit paths and labels. Without WebGL it all falls back to 2D.
const VS = `
attribute vec2 aDisk; attribute vec3 aGlobe; attribute vec3 aInfo;
uniform vec4 uCam; uniform vec4 uView; uniform vec4 uP; uniform float uDpr; uniform float uSet;
varying float vA;
void main() {
  float d = min(aInfo.x, 7.0);
  float a = uCam.z + uCam.y * (mod(d, 2.0) > .5 ? 1.0 : -1.0) * (.6 + .25 * d);
  float ca = cos(a), sa = sin(a), cp = cos(uCam.w), sp = sin(uCam.w);
  vec3 q0 = vec3(aGlobe.x * ca + aGlobe.z * sa, aGlobe.y, -aGlobe.x * sa + aGlobe.z * ca);
  vec3 gq = vec3(q0.x, q0.y * cp - q0.z * sp, q0.y * sp + q0.z * cp);
  float f = uCam.x;
  vec3 q = vec3(mix(aDisk, gq.xy, f), gq.z * f);
  float k = uP.y / max(uP.y * .25, uP.y - q.z), s = uP.x;
  vec2 p = vec2(uView.z * .5 + (q.x * k - uView.x) * s, uView.w * .5 + (q.y * k - uView.y) * s);
  gl_Position = vec4(p.x / uView.z * 2.0 - 1.0, 1.0 - p.y / uView.w * 2.0, 0.0, 1.0);
  gl_PointSize = aInfo.z * k * uDpr;
  float face = 1.0 - f * .7 * (1.0 - clamp(q.z / uP.z * .5 + .5, 0.0, 1.0));
  float r = mix(length(aDisk), length(aGlobe), f);
  float set = uSet < .5 ? 1.0 - f : (uSet < 1.5 ? f : 1.0);
  vA = aInfo.y * step(r, uP.w) * face * set;
}`;
const FS = `
precision mediump float;
uniform vec3 uColor; uniform float uFade; uniform float uRound;
varying float vA;
void main() {
  float a = vA * uFade;
  if (uRound > .5) { float d = length(gl_PointCoord - .5); if (d > .5) discard; a *= smoothstep(.5, .3, d); }
  gl_FragColor = vec4(uColor * a, a);
}`;
const glc = $('gl'), GL_DPR = 1;
let gl = null, GLP = null, glBufs = null, GL_SOFT = false;
function glInit() {
  try {
    gl = glc.getContext('webgl', { antialias: true, premultipliedAlpha: true, alpha: true });
    if (!gl) return;
    const sh = (type, src) => { const x = gl.createShader(type); gl.shaderSource(x, src); gl.compileShader(x); if (!gl.getShaderParameter(x, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(x)); return x; };
    const pr = gl.createProgram(); gl.attachShader(pr, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, FS)); gl.linkProgram(pr);
    if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(pr));
    GLP = { pr, aDisk: gl.getAttribLocation(pr, 'aDisk'), aGlobe: gl.getAttribLocation(pr, 'aGlobe'), aInfo: gl.getAttribLocation(pr, 'aInfo'), u: {} };
    for (const u of ['uCam', 'uView', 'uP', 'uDpr', 'uSet', 'uColor', 'uFade', 'uRound']) GLP.u[u] = gl.getUniformLocation(pr, u);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    GL_SOFT = /swiftshader|basic render|llvmpipe|software/i.test(dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : '');
  } catch (e) { console.warn('WebGL off, drawing the web in 2D:', e); gl = null; GLP = null; }
}
// Wires are straight; only where they meet a node do they round off. At each end a wire turns
// smoothly into the line it continues across that node (its straightest neighbour), so a path through
// the web flows round its corners instead of meeting at a point. Works the same in 2D and 3D.
const vsub = (p, q) => p.map((v, i) => v - q[i]), vlen = p => Math.hypot(...p), vdot = (p, q) => p.reduce((s, v, i) => s + v * q[i], 0);
const vnorm = p => { const l = vlen(p) || 1; return p.map(v => v / l); };
const CORNER_MAX = .7;   // a rounded end turns at most ~40 degrees away from the straight line
function clampTan(t, u) {
  const d = vdot(t, u); if (d >= Math.cos(CORNER_MAX)) return t;
  const p = t.map((v, i) => v - u[i] * d), pl = vlen(p); if (pl < 1e-6) return u;
  return u.map((v, i) => v * Math.cos(CORNER_MAX) + p[i] / pl * Math.sin(CORNER_MAX));
}
// the direction a wire leaves node pa toward pb, rounded into the neighbour it continues from
function endTangent(pa, pb, others) {
  const u = vnorm(vsub(pb, pa)); let best = null, bd = -.1;            // corners sharper than ~95 degrees stay corners
  for (const x of others) { const w = vnorm(vsub(pa, x)), d = vdot(w, u); if (d > bd) { bd = d; best = w; } }
  return best ? clampTan(vnorm(best.map((v, i) => v + u[i])), u) : u;
}
// points of a wire pa -> pb: straight, except a short rounded end (length up to r) wherever it turns
function filletPath(pa, pb, ta, tb, r, n) {
  const u = vnorm(vsub(pb, pa)), f = Math.min(r, vlen(vsub(pb, pa)) * .3);
  const ea = pa.map((v, i) => v + u[i] * f), eb = pb.map((v, i) => v - u[i] * f);
  const cub = (p0, p1, p2, p3, t) => { const s = 1 - t; return p0.map((_, i) => s * s * s * p0[i] + 3 * s * s * t * p1[i] + 3 * s * t * t * p2[i] + t * t * t * p3[i]); };
  const out = [pa], bendA = vdot(ta, u) < .9995, bendB = vdot(tb, u) < .9995;
  if (bendA) { const c1 = pa.map((v, i) => v + ta[i] * f * .55), c2 = ea.map((v, i) => v - u[i] * f * .45); for (let k = 1; k <= n; k++) out.push(cub(pa, c1, c2, ea, k / n)); }
  if (bendB) { const c1 = eb.map((v, i) => v + u[i] * f * .45), c2 = pb.map((v, i) => v - tb[i] * f * .55); out.push(eb); for (let k = 1; k <= n; k++) out.push(cub(eb, c1, c2, pb, k / n)); }
  else out.push(pb);
  return out;
}
// static buffers, rebuilt when the map loads: flat x,y | globe x,y,z | depth, alpha, point size
function glBuild() {
  if (!GLP) return;
  const mk = arr => { const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(arr), gl.STATIC_DRAW); return { b, n: arr.length / 8 }; };
  const V = (n, al, size) => [n.dx, n.dy, n.gx, n.gy, n.gz, n.depth, al, size];
  const flatL = [], globeL = [], front = [], back = [];
  // who each node is wired to, on the flat map (web + spokes) and on the globe
  const spokes = [...G.values()].filter(n => n.base && n.depth <= 2 && parentOf(n)).map(n => [parentOf(n), n]);
  const adjOf = links => { const m = new Map(), add = (x, y) => { let l = m.get(x); if (!l) m.set(x, l = []); l.push(y); }; for (const [x, y] of links) { add(x, y); add(y, x); } return m; };
  const adjFlat = adjOf([...webFlat, ...spokes]), adjGlobe = adjOf(webGlobe);
  // one wire: straight, its ends rounded into the wires it continues (flat ones on the map, globe ones on the globe)
  const link = (out, a, c, al, onGlobe) => {
    const P = n => onGlobe ? [n.gx, n.gy, n.gz] : [n.dx, n.dy], adj = onGlobe ? adjGlobe : adjFlat;
    const pa = P(a), pb = P(c), u = vnorm(vsub(pb, pa)), L = vlen(vsub(pb, pa)) || 1;
    const ta = endTangent(pa, pb, (adj.get(a) || []).filter(x => x !== c).map(P));
    const tb = endTangent(pb, pa, (adj.get(c) || []).filter(x => x !== a).map(P)).map(v => -v);
    const pts = filletPath(pa, pb, ta, tb, 22, 4);
    const V = p => {
      const s = clamp01(vdot(vsub(p, pa), u) / L);   // the other place (flat or globe) just follows along the wire
      const f = onGlobe ? [a.dx + (c.dx - a.dx) * s, a.dy + (c.dy - a.dy) * s] : p;
      const q = onGlobe ? p : [a.gx + (c.gx - a.gx) * s, a.gy + (c.gy - a.gy) * s, a.gz + (c.gz - a.gz) * s];
      return [f[0], f[1], q[0], q[1], q[2], s < .5 ? a.depth : c.depth, al, 0];
    };
    for (let i = 1; i < pts.length; i++) out.push(...V(pts[i - 1]), ...V(pts[i]));
  };
  for (const [a, c, bk] of webFlat) link(flatL, a, c, [.09, .18, .32][bk], false);
  for (const [a, c, bk] of webGlobe) link(globeL, a, c, [.1, .2, .34][bk], true);
  for (const [p, n] of spokes) link(flatL, p, n, .13, false);
  for (const n of G.values()) {
    if (!n.base) continue;
    if (n.kind === K.ROOT) continue;
    if (n.depth <= 2) front.push(...V(n, .85, 6.2));
    else back.push(...V(n, n.depth === 3 ? .7 : .5, n.depth === 3 ? 4.2 : 3.6));
  }
  if (glBufs) Object.values(glBufs).forEach(x => gl.deleteBuffer(x.b));
  glBufs = { flatL: mk(flatL), globeL: mk(globeL), back: mk(back), front: mk(front) };
}
function glDraw(fade, revealR) {
  gl.viewport(0, 0, glc.width, glc.height); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
  if (!glBufs) return;
  gl.useProgram(GLP.pr);
  const U = GLP.u;
  gl.uniform4f(U.uCam, cam.fold, cam.spin, cam.yaw, cam.pitch);
  gl.uniform4f(U.uView, view.x, view.y, W, H); gl.uniform4f(U.uP, view.s, FOCAL, globeR, revealR); gl.uniform1f(U.uDpr, GL_DPR);
  const webC = theme.web.split(',').map(v => v / 255), litC = rgbOf(theme.lit).split(',').map(v => v / 255);
  const draw = (buf, mode, set, color, f, round) => {
    if (!buf.n) return;
    gl.bindBuffer(gl.ARRAY_BUFFER, buf.b);
    gl.enableVertexAttribArray(GLP.aDisk); gl.vertexAttribPointer(GLP.aDisk, 2, gl.FLOAT, false, 32, 0);
    gl.enableVertexAttribArray(GLP.aGlobe); gl.vertexAttribPointer(GLP.aGlobe, 3, gl.FLOAT, false, 32, 8);
    gl.enableVertexAttribArray(GLP.aInfo); gl.vertexAttribPointer(GLP.aInfo, 3, gl.FLOAT, false, 32, 20);
    gl.uniform1f(U.uSet, set); gl.uniform3f(U.uColor, color[0], color[1], color[2]); gl.uniform1f(U.uFade, f); gl.uniform1f(U.uRound, round ? 1 : 0);
    gl.drawArrays(mode, 0, buf.n);
  };
  if (cam.fold < 1) draw(glBufs.flatL, gl.LINES, 0, webC, fade, false);
  if (cam.fold > 0) draw(glBufs.globeL, gl.LINES, 1, webC, fade, false);
  draw(glBufs.back, gl.POINTS, 2, webC, fade * .9 + .1, true);
  draw(glBufs.front, gl.POINTS, 2, litC, 1, true);
}

// Each frame books the next one ~12 ms later and then waits for the screen's next refresh, so a
// 240 Hz screen wakes Orbis ~60 times a second instead of 240 (asking every refresh and skipping
// most kept the page and the GPU process busy for nothing).
// A lit path through a chain's folders: straight hops that round off where they pass a folder, so
// the path flows through each folder instead of turning a sharp corner there. Sampled as CURVE_SEG
// evenly spaced points per hop (the paths grow out at an even speed), worked out once per chain per frame.
const CURVE_SEG = 12;
let curveCache = new Map(), curveFrame = -1;
function curve(c) {
  if (curveFrame !== T) { curveCache = new Map(); curveFrame = T; }
  let out = curveCache.get(c);
  if (out) return out;
  const P = c.map(n => [n.px, n.py]);
  // the direction the path runs through each folder (none at the ends, or at a hairpin turn)
  const tan = P.map((p, i) => {
    if (!i || i === P.length - 1) return null;
    const w = vnorm(vsub(p, P[i - 1])), u = vnorm(vsub(P[i + 1], p));
    return vdot(w, u) > -.1 ? vnorm(w.map((v, k) => v + u[k])) : null;
  });
  out = [P[0]];
  for (let i = 0; i < P.length - 1; i++) {
    const a = P[i], b = P[i + 1], u = vnorm(vsub(b, a));
    const dense = filletPath(a, b, tan[i] ? clampTan(tan[i], u) : u, tan[i + 1] ? clampTan(tan[i + 1], u) : u, 26, 8);
    const cum = [0]; for (let k = 1; k < dense.length; k++) cum.push(cum[k - 1] + vlen(vsub(dense[k], dense[k - 1])));
    const tot = cum[cum.length - 1]; let k = 1;
    for (let s = 1; s <= CURVE_SEG; s++) {
      const want = tot * s / CURVE_SEG; while (k < dense.length - 1 && cum[k] < want) k++;
      const f = (want - cum[k - 1]) / ((cum[k] - cum[k - 1]) || 1), p = dense[k - 1], q = dense[k];
      out.push([p[0] + (q[0] - p[0]) * f, p[1] + (q[1] - p[1]) * f]);
    }
  }
  curveCache.set(c, out);
  return out;
}

function frame(now) {
  if (document.hidden) { running = false; return; }                   // minimised or covered: nothing at all
  setTimeout(() => requestAnimationFrame(frame), fpsTarget() === 30 ? 28 : 12);
  perfSample(now);
  lastDraw = now;
  const dt = Math.min(.1, (now - last) / 1000); last = now; T += dt;
  if (view.to) {
    const k = 1 - Math.pow(.012, Math.min(dt, .05));
    view.x += (view.to.x - view.x) * k; view.y += (view.to.y - view.y) * k; view.s += (view.to.s - view.s) * k;
    if (Math.abs(view.to.s - view.s) < .001 && Math.abs(view.to.x - view.x) < .3 && Math.abs(view.to.y - view.y) < .3) { view.x = view.to.x; view.y = view.to.y; view.s = view.to.s; view.to = null; }
  }
  if (!drift.on && G.size && !searching() && !sel) startDrift();
  else if (drift.on && (searching() || sel)) stopDrift();
  // while the globe turns, it stays framed in the middle - whatever framing a search left behind
  if (drift.on) { const t = globeView(), c = view.to || view; if (Math.abs(c.x - t.x) > .5 || Math.abs(c.y - t.y) > .5 || Math.abs(c.s - t.s) > 1e-3) view.to = t; }
  stepCamera(dt);
  camFrame();
  for (const n of G.values()) project(n);
  if (pickAt && !drag) { hover = pick(pickAt.x, pickAt.y); pickAt = null; }

  const intro = T - introT0;                                   // seconds since the map arrived
  const revealR = intro < 3 ? (intro - .45) * 900 : 1e9;       // the web spreads out from the core
  const lit = litHits();
  const key = lit.map(h => h.node.id).join(',');
  if (key !== litKey) {                                        // new results: the lines grow out
    if (!hl && !litFromHover && lit.length) grow = { t0: T };
    litFromHover = !!hl; litKey = key;
  }
  const fade = lit.length ? .5 : 1, light = theme.light;
  flat(); g.clearRect(0, 0, W, H);

  // web, spokes, dots - deeper ones smaller and dimmer (WebGL; 2D only as a fallback)
  const shown = n => intro >= 3 || radius(n) < revealR;
  if (GLP) glDraw(fade, intro >= 3 ? 1e9 : revealR);
  else {
    for (const b of [0, 1, 2]) {
      g.beginPath();
      for (const [a, c, bk] of (cam.fold < .5 ? webFlat : webGlobe)) { if (bk !== b || !shown(a) || !shown(c)) continue; g.moveTo(a.px, a.py); g.lineTo(c.px, c.py); }
      g.strokeStyle = `rgba(${theme.web},${[.09, .18, .32][b] * fade})`; g.lineWidth = .8; g.stroke();
    }
    g.beginPath();
    for (const n of G.values()) { if (!n.base || n.depth > 2 || !shown(n)) continue; const p = parentOf(n); if (p) { g.moveTo(p.px, p.py); g.lineTo(n.px, n.py); } }
    g.strokeStyle = `rgba(${theme.web},${.13 * fade})`; g.stroke();
    for (const [lo, hi, rr, al] of [[0, 2, 2.6, .85], [3, 3, 1.6, .7], [4, 99, 1.3, .5]]) {
      g.beginPath();
      for (const n of G.values()) {
        if (!n.base || n.kind === K.ROOT || n.depth < lo || n.depth > hi || !shown(n)) continue;
        const r = rr * n.pk; g.moveTo(n.px + r, n.py); g.arc(n.px, n.py, r, 0, 6.3);
      }
      g.fillStyle = lo === 0 ? theme.lit : `rgba(${theme.web},1)`; g.globalAlpha = al * (lo ? fade * .9 + .1 : .85); g.fill(); g.globalAlpha = 1;
    }
  }

  // activity glow: recently changed folders breathe in the heat colour
  g.globalCompositeOperation = light ? 'source-over' : 'lighter';
  if (!lite()) for (const q of hot) {
    if (!shown(q.n)) continue;
    const pulse = reduce ? .7 : .55 + .45 * Math.sin(T * 1.6 + q.ph), r = (7 + 10 * q.h) * q.n.pk;
    g.globalAlpha = (light ? .4 : .6) * q.h * pulse * (lit.length ? .5 : 1) * facing(q.n);
    g.drawImage(sprites.heat, q.n.px - r, q.n.py - r, r * 2, r * 2);
  }
  g.globalAlpha = 1; g.globalCompositeOperation = 'source-over';

  // live activity pulses
  pulses = pulses.filter(q => T - q.t0 < 1.6);
  for (const q of pulses) {
    const k = (T - q.t0) / 1.6;
    g.strokeStyle = theme.heat; g.globalAlpha = (1 - k) * .9 * facing(q.n); g.lineWidth = 1.5;
    g.beginPath(); g.arc(q.n.px, q.n.py, 6 + k * 26, 0, 6.3); g.stroke();
  }
  g.globalAlpha = 1;
  // landmarks on the near side of the globe
  if (cam.fold > .3 && !lit.length && !lite()) {
    const fa = (cam.fold - .3) / .7, placedL = driveLabels().map(d => ({ x: d.x - d.w / 2, y: d.y, w: d.w }));
    g.font = '600 10px Bahnschrift,"Segoe UI",sans-serif'; g.letterSpacing = '1.6px'; g.textBaseline = 'middle';
    for (const n of (ttMode ? ttMode.marks : landmarks)) {
      const v = facing(n); if (v < .72 || !shown(n) || Math.hypot(n.px - (W / 2 + C.ox), n.py - (H / 2 + C.oy)) < coreSize() * 1.45) continue;   // not over the core
      const t = (n.kind === K.DRIVE ? n.name + '\\' : n.name).toUpperCase() + (ttMode ? ` · ${num(ttMode.counts.get(n.id) || 0)}` : ''), w = g.measureText(t).width, x = n.px + 9, y = n.py;
      if (placedL.some(b => x < b.x + b.w && b.x < x + w && Math.abs(y - b.y) < 13)) continue;
      placedL.push({ x, y, w });
      g.globalAlpha = fa * (v - .72) / .28 * .85; g.fillStyle = n.kind === K.DRIVE ? theme.acc : theme.ink; g.fillText(t, x, y);
    }
    g.globalAlpha = 1; g.letterSpacing = '0px'; g.textBaseline = 'alphabetic';
  }

  drawCore(T, intro);
  drawBeams(shown);                          // over the orb: a beam into a drive ends on its mark on the ring

  // lit paths: each one grows out from the core, segment by segment; the label fades in on arrival
  const placed = driveLabels().map(d => ({ x: d.x - d.w / 2, y: d.y - 10, w: d.w, h: 20 }));
  g.lineCap = g.lineJoin = 'round';
  lit.forEach((h, k) => {
    const c = h.chain, gp = reduce ? 99 : (T - grow.t0 - k * .06) / .07;   // hops drawn so far
    const cp = curve(c), upto = Math.min(cp.length - 1, gp * CURVE_SEG), whole = Math.floor(upto);
    if (upto <= 0) return;
    const pts = cp.slice(0, whole + 1);
    if (upto > whole && cp[whole + 1]) { const a = cp[whole], b = cp[whole + 1], f = upto - whole; pts.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]); }
    const line = () => { g.beginPath(); pts.forEach(([x, y], i) => i ? g.lineTo(x, y) : g.moveTo(x, y)); g.stroke(); };
    g.globalCompositeOperation = light ? 'source-over' : 'lighter';
    g.strokeStyle = theme.acc; g.globalAlpha = light ? .16 : .22; g.lineWidth = 7; line();
    g.globalCompositeOperation = 'source-over'; g.globalAlpha = 1;
    g.strokeStyle = theme.lit; g.lineWidth = 1.5; line();
    g.fillStyle = theme.lit;
    for (let j = 1; j < c.length - 1 && j <= gp; j++) { g.beginPath(); g.arc(c[j].px, c[j].py, 2.4, 0, 6.3); g.fill(); }   // the folders it passes
    const arrived = clamp01((gp - (c.length - 1)) / 3);
    if (arrived > 0) {
      const n = h.node, tint = tintOf(h), spr = sprites.type[typeOf(h.name, h.kind)] || sprites.acc;
      g.globalAlpha = arrived; g.drawImage(spr, n.px - 18, n.py - 18, 36, 36);
      g.fillStyle = theme.lit; g.beginPath(); g.arc(n.px, n.py, 4.2, 0, 6.3); g.fill();
      g.strokeStyle = tint; g.globalAlpha = .8 * arrived; g.lineWidth = 1; g.beginPath(); g.arc(n.px, n.py, 9, 0, 6.3); g.stroke(); g.globalAlpha = 1;
      label(n, h.name, sub(h), tint, placed, k === 0, arrived * Math.max(.45, facing(n)));
    }
  });

  if (sel) {
    const ph = reduce ? 0 : (T * 1.1) % 1;
    g.strokeStyle = theme.acc; g.globalAlpha = .9 - ph * .9; g.lineWidth = 1.2;
    g.beginPath(); g.arc(sel.px, sel.py, 12 + ph * 16, 0, 6.3); g.stroke(); g.globalAlpha = 1;
  }
  if (hover && hover.kind !== K.ROOT) {
    g.strokeStyle = theme.lit; g.lineWidth = 1; g.beginPath(); g.arc(hover.px, hover.py, 8, 0, 6.3); g.stroke();
    const isFile = hover.kind === K.FILE || hover.kind === K.LINK;
    const info = isFile ? fmt(hover.size) : `${num(hover.count)} ITEMS · ${fmt(hover.size)}`;
    label(hover, hover.kind === K.DRIVE ? hover.name + '\\' : hover.name, hover.recent ? `${info} · ${ago(hover.recent)}` : info, null, [], true);
  }
}
function startLoop() { if (running) return; running = true; last = performance.now(); perf.t0 = 0; requestAnimationFrame(frame); }
document.addEventListener('visibilitychange', () => { if (!document.hidden) { tickClock(); tickStats(); startLoop(); } });

// ---------------------------------------------------------------- settings in the popover
async function setPrefs(patch) {
  try { const s2 = await invoke('update_settings', { patch }); if (st) st.settings = s2; await refreshStatus(); }
  catch (e) { toast(String(e)); }
}
// The settings fold into sections; a closed one says how it is set in a few words
const prefSums = {
  sumlook: S => [THEMES[themeKey] && THEMES[themeKey].label, (caps.fps60 ? S.fps : '30') === 'auto' ? 'auto fps' : (caps.fps60 ? S.fps : '30') + ' fps', lite() ? 'lite' : ''],
  sumsearch: S => ['names', S.semantic && st.sem && st.sem.available ? 'meaning' : '', setting('fulltext', true) && textInfo && textInfo.available ? 'exact text' : ''],
  sumscreen: S => [S.live ? 'live' : '', setting('news', false) ? 'news' : ''],
  sumvoice: () => [{ off: 'off', push: 'push to talk', wake: '“Orbis”' }[voiceMode()]],
  sumsaver: S => [S.saver ? S.saver_minutes + ' min' : 'off', S.saver && S.saver_lock ? 'password' : ''],
  sumstart: () => [st.autostart ? 'with Windows' : 'by hand', st.autostart && setting('tray_start', false) ? 'tray' : ''],
};
function renderPrefSums() {
  if (!st || !st.settings) return;
  for (const [id, f] of Object.entries(prefSums)) { const el = $(id); if (el) el.textContent = f(st.settings).filter(Boolean).join(' · ') || 'off'; }
}
function openPrefs(sec) {
  $('pop').hidden = false; $('gear').setAttribute('aria-expanded', 'true');
  const d = document.querySelector(`.psec[data-sec="${sec}"]`); if (d) { d.open = true; d.scrollIntoView({ block: 'nearest' }); }
}
// the section last opened opens again next time
document.querySelectorAll('.psec').forEach(d => d.addEventListener('toggle', () => { if (d.open) try { localStorage.setItem('orbis.prefSec', d.dataset.sec); } catch { /* fine */ } }));
try { const d = document.querySelector(`.psec[data-sec="${localStorage.getItem('orbis.prefSec') || 'look'}"]`); if (d) d.open = true; } catch { /* fine */ }
function renderPrefs() {
  if (!st || !st.settings) return;
  const S = st.settings, e = st.sem || {};
  computeCaps();
  const fpsNow = caps.fps60 ? S.fps : '30', visNow = lite() ? 'lite' : 'full';
  document.querySelectorAll('[data-fps]').forEach(b => { b.setAttribute('aria-pressed', String(b.dataset.fps === fpsNow)); b.disabled = b.dataset.fps !== '30' && !caps.fps60; b.title = b.disabled ? caps.why.fps60 : ''; });
  document.querySelectorAll('[data-vis]').forEach(b => { b.setAttribute('aria-pressed', String(b.dataset.vis === visNow)); b.disabled = b.dataset.vis === 'full' && !caps.full; b.title = b.disabled ? caps.why.full : ''; });
  const why = [...new Set([!caps.fps60 && caps.why.fps60, !caps.full && caps.why.full].filter(Boolean))];
  $('pcap').hidden = !why.length;
  $('pcap').innerHTML = esc(why.join(' ')) + (S.perf_cap ? '<button type="button" id="pretry">TRY AGAIN</button>' : '');
  $('psvlock').hidden = !S.saver;
  $('psvlock').setAttribute('aria-pressed', String(!!S.saver_lock));
  document.querySelectorAll('[data-viz]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.viz === (S.viz || 'ring'))));
  document.querySelectorAll('[data-svmin]').forEach(b => b.setAttribute('aria-pressed', String(S.saver ? +b.dataset.svmin === S.saver_minutes : b.dataset.svmin === '0')));
  renderFeeds(); renderVoicePrefs(); renderTextPref();
  $('plive').setAttribute('aria-pressed', String(!!S.live));
  $('pwebart').setAttribute('aria-pressed', String(!!S.web_art));
  $('psem').setAttribute('aria-pressed', String(!!(S.semantic && e.available)));
  $('psem').disabled = !caps.sem && !S.semantic; $('psem').title = caps.sem ? '' : caps.why.sem;
  $('psem').textContent = 'Search by meaning' + (e.installing ? ' · installing…' : !e.available ? ' · install' : '');
  $('psemline').innerHTML = e.installing ? `<span>${esc(engineMsg)}</span>` : e.available && S.semantic ? `<span>runs on</span> ${esc(e.device || deviceName(S.sem_device))}` : '';
  renderPrefSums();
}
$('pfps').onclick = e => { const b = e.target.closest('[data-fps]'); if (b) setPrefs({ fps: b.dataset.fps }); };
$('pvis').onclick = e => { const b = e.target.closest('[data-vis]'); if (b) setPrefs({ visuals: b.dataset.vis }); };
$('plive').onclick = () => setPrefs({ live: !setting('live', true) });
$('pcomp').onclick = () => openScreens(true);
let textInfo = null;
async function loadTextInfo() { try { textInfo = await invoke('text_status'); } catch { /* fine */ } renderTextPref(); }
function renderTextPref() {
  const on = setting('fulltext', true), t = textInfo || {};
  $('ptext').setAttribute('aria-pressed', String(on && !!t.available));
  $('ptext').textContent = 'Exact text in documents' + (t.available ? '' : ' · needs the engine');
  $('ptextline').innerHTML = !t.available ? '<span>Install search by meaning first: the same engine reads the documents.</span>'
    : !on ? '' : t.running ? `<span>reading</span> ${num(t.done)} <span>of</span> ${num(t.of)} <span>new or changed documents</span>`
    : t.files ? `${num(t.files)} <span>documents read · numbers and codes are found inside them</span>` : '<span>starts reading your documents in a minute</span>';
}
// ---------------------------------------------------------------- faces: who is in your photos
// Off until turned on (a ~40 MB download); found and kept on this PC only. The People panel names the
// groups of faces once; then a person's name - "photos of me", "Ahmed", "me and Sara" - finds their photos.
let faceInfo = null, faceProg = null, faceNames = [];
async function loadFaceInfo() { try { faceInfo = await invoke('face_status'); } catch { /* an older build */ } renderFacePref(); }
async function loadFaceNames() { try { faceNames = await invoke('face_names'); } catch { faceNames = []; } }
function renderFacePref() {
  const on = setting('faces', false), f = faceInfo || {}, el = $('pfacesline'); if (!el) return;
  $('pfaces').setAttribute('aria-pressed', String(on && !!f.available));
  $('pfaces').textContent = 'Faces in photos' + (faceProg ? ' · installing…' : '');
  $('ppeople').hidden = !(on && f.available);
  el.innerHTML = faceProg ? `<span>${esc(faceProg.msg)}</span><div class="wbar"><i style="width:${faceProg.pct}%"></i></div>`
    : !on ? '<span>Who is in your photos: name each person once, then search “photos of me”. Stays on this PC.</span>'
    : !f.available ? '<span>Needs a small download (about 40 MB).</span>'
    : f.running ? `<span>looking at</span> ${num(f.done)} <span>of</span> ${num(f.of)} <span>new photos</span>`
    : `${num(f.faces)} <span>faces in</span> ${num(f.photos)} <span>photos ·</span> ${num(f.people)} <span>${f.people === 1 ? 'person' : 'people'} named</span>`;
}
$('pfaces').onclick = async () => {
  const on = !setting('faces', false);
  await setPrefs({ faces: on });
  if (on && !(faceInfo && faceInfo.available)) {
    faceProg = { pct: 2, msg: 'Starting…' }; renderFacePref();
    try { await invoke('face_setup'); } catch (e) { faceProg = null; toast(String(e)); }
  }
  loadFaceInfo();
};
listen('faces-progress', e => { const p = e.payload; faceProg = p.pct >= 100 || p.error ? null : { pct: p.pct, msg: p.msg }; if (p.error) toast(p.msg); loadFaceInfo(); });
listen('faces-changed', () => { loadFaceInfo(); loadFaceNames(); if (!$('peopled').hidden) renderPeople(); });
// "photos of me", "Ahmed", "me and Sara", "صور احمد": names Orbis knows, and nothing else, make a search for
// photos. A name one letter off still counts (Sara, Sarah). Asked for someone known *with* a name it does
// not know ("my pictures with sam"), the known ones' photos come, and a word on who to name.
const PEOPLE_FILL = /^(photos?|pictures?|pics?|images?|of|with|and|&|the|صور|صورة|مع|و)$/;
const ASKING = /^(photos?|pictures?|pics?|images?|with|and|&|صور|صورة|مع|و)$/;
const ME_WORDS = /^(me|myself|انا|صوري)$/;
const foldAr = s => s.toLowerCase().replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي');
function nearly(a, b) {          // the same, or one letter added, dropped or changed (names of 4+ letters)
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 4 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, d = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++d > 1) return false;
    if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
  }
  return d + (a.length - i) + (b.length - j) <= 1;
}
// -> { slots: [{ ids }], unknown: [...] }: each name typed becomes a slot of the people it can be - a whole
// name ("sam carter") the one person, a first name ("sam") everyone who has it
function peopleQuery(q) {
  if (!faceNames.length || !setting('faces', false)) return null;
  const words = foldAr(q).split(/[\s,]+/).filter(Boolean), slots = [], unknown = [];
  // every name a person goes by - their name and their other names (Samuel, سام) - is one way to find them
  const known = faceNames.flatMap(([id, n, isMe, , aka]) => [n, ...(aka || [])].map(x => ({ id, me: isMe, w: foldAr(x).split(/\s+/) })));
  const meP = known.find(k => k.me);
  let asking = false, meAsked = false;
  for (let i = 0; i < words.length;) {
    let len = 0, ids = [];
    for (const k of known) {             // a whole name, the longest that fits
      if (k.w.length >= len && k.w.every((x, j) => words[i + j] && nearly(words[i + j], x))) {
        if (k.w.length > len) { len = k.w.length; ids = []; }
        if (!ids.includes(k.id)) ids.push(k.id);
      }
    }
    if (!len) { ids = [...new Set(known.filter(k => nearly(words[i], k.w[0])).map(k => k.id))]; len = ids.length ? 1 : 0; }   // a first name
    if (len) { slots.push({ ids }); i += len; continue; }
    if (ME_WORDS.test(words[i]) || (words[i] === 'my' && /^(photos?|pictures?|pics)$/.test(words[i + 1] || ''))) { meAsked = true; asking = true; i++; continue; }
    if (PEOPLE_FILL.test(words[i])) { asking = asking || ASKING.test(words[i]); i++; continue; }
    unknown.push(words[i]); i++;
  }
  if (meAsked && meP && !slots.some(s => s.ids.length === 1 && s.ids[0] === meP.id)) slots.unshift({ ids: [meP.id] });
  if (!slots.length) return null;                               // no one Orbis knows: an ordinary search
  if (unknown.length && !asking) return null;                   // "ahmed invoice": a file search with a name in it
  return { slots, unknown };
}
// every way to read it - one person from each slot - and the photos each has (the empty ones left out)
async function photoSets(who) {
  let combos = [[]];
  for (const s of who.slots) combos = combos.flatMap(c => s.ids.filter(id => !c.includes(id)).map(id => [...c, id])).slice(0, 8);
  const sets = await Promise.all(combos.map(ids => invoke('photos_of', { people: ids, limit: 120 }).then(hits => ({ people: ids, hits })).catch(() => ({ people: ids, hits: [] }))));
  return sets.filter(s => s.hits.length);
}
function openPeople() { $('pop').hidden = true; $('gear').setAttribute('aria-expanded', 'false'); $('peopled').hidden = false; renderPeople(); }
async function renderPeople() {
  const box = $('peoplebox'); let r;
  try { r = await invoke('face_people'); } catch (e) { box.innerHTML = `<h1 id="pplT">PEOPLE</h1><p class="wsub">${esc(String(e))}</p>`; return; }
  const img = p => `<img src="${window.__TAURI__.core.convertFileSrc(p)}" alt="" loading="lazy">`;
  const f = faceInfo || {};
  box.innerHTML = `<h1 id="pplT">PEOPLE</h1>
    <p class="wsub">The faces in your photos, grouped by person. Name a group once; that person's new photos join by themselves. A name already in use asks whether it is the same person (two people can share a name). Then search “photos of me”, a first or full name, or “me and …”. Click a face that is someone else to take it out. Everything stays on this PC.${f.running ? ` Still looking at photos: ${num(f.done)} of ${num(f.of)}.` : ''}</p>
    ${r.people.length ? `<div class="pplsec">NAMED · ${r.people.length}</div><div class="pplgrid">${r.people.map(p => `<div class="pplcard named">
      <div class="pplf">${p.faces.slice(0, 4).map(img).join('')}</div>
      <b dir="auto" data-pnamebox="${p.id}">${esc(p.name)}${p.me ? ' <small>· you</small>' : ''}</b>
      ${p.aliases.length ? `<em class="paka" dir="auto" data-pakabox="${p.id}">also ${p.aliases.map(esc).join(' · ')}</em>` : `<em class="paka" data-pakabox="${p.id}" hidden></em>`}
      <span>${num(p.photos)} photo${p.photos === 1 ? '' : 's'}</span>
      <div class="pplacts"><button type="button" data-pfind="${esc(p.me ? 'me' : p.name)}" data-pid="${p.id}">PHOTOS</button><button type="button" data-prename="${p.id}" data-old="${esc(p.name)}">RENAME</button><button type="button" data-paka="${p.id}" data-old="${esc(p.aliases.join(', '))}" title="Other names they go by: Samuel, سام, Abu Sami">OTHER NAMES</button></div></div>`).join('')}</div>` : ''}
    ${(() => {   // the people in photos with you first: the ones you are likeliest to name
      const card = g => `<div class="pplcard" data-gcard="${g.id}">
      <div class="pplf">${g.faces.slice(0, 4).map(([fid, p]) => `<button type="button" class="pface" data-face="${fid}" title="Not this person: take this face out">${img(p)}</button>`).join('')}</div>
      <span>${num(g.photos)} photo${g.photos === 1 ? '' : 's'}${g.with_me ? ` · with you in ${num(g.with_me)}` : ''}</span>
      <input data-gname="${g.id}" placeholder="Name, then Enter" spellcheck="false" autocomplete="off" dir="auto">
      <div class="pplacts"><button type="button" data-gme="${g.id}">THAT'S ME</button><button type="button" data-ghide="${g.id}" title="Not someone to name (a stranger, a poster, a stock photo): out of this list">HIDE</button></div></div>`;
      const withMe = r.groups.filter(g => g.with_me), rest = r.groups.filter(g => !g.with_me);
      if (!r.groups.length) return `<div class="pplsec">WHO IS THIS?</div><p class="wsub">${f.running ? 'Faces appear here as the photos are looked at.' : 'No faces are waiting for a name.'}</p>`;
      return (withMe.length ? `<div class="pplsec">IN PHOTOS WITH YOU · ${withMe.length}</div><div class="pplgrid">${withMe.map(card).join('')}</div>` : '')
        + (rest.length ? `<div class="pplsec">${withMe.length ? 'OTHERS' : 'WHO IS THIS?'} · ${rest.length}</div><div class="pplgrid">${rest.map(card).join('')}</div>` : '');
    })()}
    <div class="acts2"><button type="button" class="pri" data-pplx>CLOSE</button></div>`;
}
$('ppeople').onclick = openPeople;
$('peopled').addEventListener('click', async e => {
  if (e.target === $('peopled') || e.target.closest('[data-pplx]')) { $('peopled').hidden = true; $('q').focus(); return; }
  const t = e.target.closest('[data-gme],[data-ghide],[data-face],[data-pfind],[data-prename],[data-gsame],[data-gnew],[data-paka]'); if (!t) return;
  if (t.dataset.paka) {    // their other names, in a box: commas between them
    const b = $('peoplebox').querySelector(`[data-pakabox="${t.dataset.paka}"]`);
    b.outerHTML = `<input data-palias="${t.dataset.paka}" value="${esc(t.dataset.old)}" placeholder="Other names, with commas: Samuel, سام" dir="auto" spellcheck="false">`;
    $('peoplebox').querySelector(`[data-palias="${t.dataset.paka}"]`).focus(); return;
  }
  if (t.dataset.pfind) { $('peopled').hidden = true; const q = $('q'); q.value = t.dataset.pfind === 'me' ? 'photos of me' : t.dataset.pfind; q.dispatchEvent(new Event('input', { bubbles: true })); q.focus(); return; }
  if (t.dataset.prename) {   // the name becomes a box to type the new one ("" forgets them)
    const b = $('peoplebox').querySelector(`[data-pnamebox="${t.dataset.prename}"]`);
    b.outerHTML = `<input data-pname="${t.dataset.prename}" value="${esc(t.dataset.old)}" dir="auto" spellcheck="false">`;
    const inp = $('peoplebox').querySelector(`[data-pname="${t.dataset.prename}"]`); inp.focus(); inp.select(); return;
  }
  try {
    if (t.dataset.gme) { await invoke('name_group', { group: +t.dataset.gme, name: '', me: true, person: null, fresh: false }); toast('Got it: that is you'); }
    else if (t.dataset.gsame) { await invoke('name_group', { group: +t.dataset.gsame, name: '', me: false, person: +t.dataset.pid, fresh: false }); toast('Joined'); }
    else if (t.dataset.gnew) { await invoke('name_group', { group: +t.dataset.gnew, name: t.dataset.name, me: false, person: null, fresh: true }); toast(`Named ${t.dataset.name}`); }
    else if (t.dataset.ghide) await invoke('hide_group', { group: +t.dataset.ghide });
    else if (t.dataset.face) await invoke('not_this_face', { face: +t.dataset.face });
  } catch (err) { toast(String(err)); }
  loadFaceNames(); loadFaceInfo(); renderPeople();
});
$('peopled').addEventListener('keydown', async e => {
  if (e.key === 'Escape') { e.stopPropagation(); $('peopled').hidden = true; $('q').focus(); return; }
  const inp = e.target.closest('[data-gname],[data-pname],[data-palias]'); if (!inp || e.key !== 'Enter') return;
  e.preventDefault();
  try {
    if (inp.dataset.gname) {
      const name = inp.value.trim(); if (!name) return;
      const r = await invoke('name_group', { group: +inp.dataset.gname, name, me: false, person: null, fresh: false });
      if (!r.done) {   // the name is someone's already: the same person, or another one?
        const img = p => `<img src="${window.__TAURI__.core.convertFileSrc(p)}" alt="">`, g = inp.dataset.gname;
        $('peoplebox').querySelector(`[data-gcard="${g}"]`).insertAdjacentHTML('beforeend', `<div class="pchoose"><span>There is already ${r.choose.length > 1 ? r.choose.length + ' people called' : ''} <b dir="auto">${esc(name)}</b>. The same person?</span>
          ${r.choose.map(c => `<button type="button" data-gsame="${g}" data-pid="${c.id}">${c.faces.slice(0, 2).map(img).join('')}<b dir="auto">${esc(c.name)}</b><small>${num(c.photos)} photos</small></button>`).join('')}
          <button type="button" class="pnew" data-gnew="${g}" data-name="${esc(name)}">ANOTHER PERSON</button></div>`);
        return;
      }
      toast(`Named ${name}`);
    }
    else if (inp.dataset.palias) { const l = await invoke('set_aliases', { person: +inp.dataset.palias, aliases: inp.value }); toast(l.length ? `Also known as ${l.join(', ')}` : 'No other names'); }
    else await invoke('rename_person', { person: +inp.dataset.pname, name: inp.value });
  } catch (err) { toast(String(err)); }
  loadFaceNames(); loadFaceInfo(); renderPeople();
});
loadFaceNames();

let arcInfo = null;
async function loadArcInfo() { try { arcInfo = await invoke('archive_status'); } catch { /* an older build */ } renderArcPref(); }
function renderArcPref() {
  const a = arcInfo, el = $('parcline'); if (!el) return;
  el.innerHTML = !a ? '' : a.running && !a.files ? '<span>reading the archives on your drives…</span>'
    : `${num(a.files)} <span>files inside</span> ${num(a.archives)} <span>archives (zip, 7z, rar) · found by name and by what they say${a.seven_zip ? '' : ' · install 7-Zip for every format and Arabic names'}</span>`;
}
listen('archives-ready', () => loadArcInfo());
$('ptext').onclick = () => { if (textInfo && !textInfo.available) { openSetup(false); return; } setPrefs({ fulltext: !setting('fulltext', true) }).then(loadTextInfo); };
$('psem').onclick = () => {
  const e = st && st.sem || {};
  if (e.installing) return;
  if (!e.available) { openSetup(false); return; }
  setPrefs({ semantic: !setting('semantic', false) });
};
$('psetup').onclick = () => { $('pop').hidden = true; openSetup(false); };
$('ptray').onclick = () => setPrefs({ tray_start: !setting('tray_start', false) });
// the touch keyboard: the switch only exists on a PC with a touch screen (one plugged in later shows it)
async function renderKbPref() {
  let i; try { i = await invoke('keyboard_info'); } catch { return; }
  const b = $('pkb');
  b.hidden = i.touch < 1;
  b.setAttribute('aria-pressed', i.enabled);
}
$('pkb').onclick = async () => { await setPrefs({ touch_keyboard: !setting('touch_keyboard', false) }); renderKbPref(); };
// music pictures from YouTube: a browser's song gets its full-size picture (its title goes to youtube.com)
$('pwebart').onclick = () => setPrefs({ web_art: !setting('web_art', false) });
setInterval(renderKbPref, 5000);
renderKbPref();
$('pcap').onclick = e => { if (e.target.id === 'pretry') { setPrefs({ perf_cap: 0 }).then(() => { computeCaps(); toast('Orbis will try the smoother settings again'); }); } };
// the screen saver in one row: OFF, or the idle minutes before Orbis comes on
$('psvmin').onclick = async e => {
  const b = e.target.closest('[data-svmin]'); if (!b) return;
  const m = +b.dataset.svmin, was = setting('saver', false);
  await setPrefs(m ? { saver: true, saver_minutes: m } : { saver: false });
  if (!m && was) toast('Orbis is no longer the screen saver');
  else if (m && !was && setting('saver', false)) toast(`Orbis is now the screen saver, after ${m} idle minute${m > 1 ? 's' : ''}`);
};
$('plock').onclick = () => { $('pop').hidden = true; $('gear').setAttribute('aria-expanded', 'false'); invoke('orbis_lock'); };
$('pviz').onclick = e => { const b = e.target.closest('[data-viz]'); if (b) setPrefs({ viz: b.dataset.viz }); };
$('psvlock').onclick = () => setPrefs({ saver_lock: !setting('saver_lock', false) });
$('psvprev').onclick = () => { $('pop').hidden = true; $('gear').setAttribute('aria-expanded', 'false'); invoke('start_saver'); };
const deviceName = d => ({ NPU: 'the NPU', GPU: 'the Intel GPU', CPU: 'the CPU' }[d] || 'the best device here');

// ---------------------------------------------------------------- voice (listening)
// Push-to-talk (Ctrl+Alt+Space anywhere, or the mic in the search box), or say "Orbis" while Orbis is
// open. The words are worked out on this PC (orbis_voice.py) and then treated like typing: "open
// Spotify" opens it, "lock the PC" locks it, anything else goes to the search box. While Orbis listens,
// the core moves with your voice. The microphone is only open while listening (in "Orbis" mode: while
// Orbis is open), never a Bluetooth headset's mic, and nothing is kept.
const voice = { installed: false, installing: false, msg: '', pct: 0, state: 'off', stream: null, ctx: null, an: null, freq: null, proc: null,
  level: 0, vis: 0, bars: new Float32Array(72), seg: null, pre: [], hot: 0, nf: .006, until: 0, busy: false, opening: false };
const voiceMode = () => setting('voice', 'off');
const CHUNK_S = 1024 / 16000;
const NOT_OWN_MIC = /hands-?free|headset|bluetooth|airpods|buds|\bbt\b/i;
// the name at the start of what was said (Whisper sometimes writes it a little differently)
const WAKE = /^\s*(?:(?:hey|ok|okay|hi)\s+)?(?:orbis|orbus|orbiss|orbys|orbiz|orbit|arbis|or bis|اوربس|أوربس|اوربيس)\b[\s,.!?،]*/i;
// after the name, a request - so "Orbis is great" or "Orbis was slow today" are talk about it, not to it
const REQUEST = /^(open|launch|start|run|find|search|look|show|check|lock|restart|reboot|shut|sleep|go|sign|log|switch|use|change|play|read|list|tell|give|what|what's|whats|when|where|who|which|how|any|do|did|my|empty|clear|cancel|never|stop|email|emails|mail|calendar|meetings?|drive|files?|folders?|documents?|downloads|desktop|settings|wifi|bluetooth|task|theme|افتح|شغل|ابحث|دور|اعرض|وين|شو|ما|ماذا|متى|كم|هل|اقفل|ايش)\b/i;
const NOISE = /^(thank you\.?|thanks for watching!?|you|bye\.?|\.+|-+)$/i;
const wordsOf = t => (t.match(/[\p{L}\p{N}]+/gu) || []).length;

async function micOpen(retried) {
  if (voice.stream) return true;
  const want = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 };
  try {
    let last = ''; try { last = localStorage.getItem('orbis.mic') || ''; } catch { /* none */ }
    const own = (await navigator.mediaDevices.enumerateDevices())
      .filter(d => d.kind === 'audioinput' && d.label && !/^(default|communications)$/.test(d.deviceId) && !NOT_OWN_MIC.test(d.label));
    const pick = own.find(d => d.deviceId === last) || own.find(d => /array|internal|built-?in|realtek|intel/i.test(d.label)) || own[0];
    voice.stream = await navigator.mediaDevices.getUserMedia({ audio: pick ? { ...want, deviceId: { exact: pick.deviceId } } : want });
    const tr = voice.stream.getAudioTracks()[0];
    if (!pick && !retried && NOT_OWN_MIC.test(tr.label)) { micClose(); return micOpen(true); }   // the names are known now
    try { localStorage.setItem('orbis.mic', tr.getSettings().deviceId || ''); } catch { /* fine */ }
    voice.ctx = new AudioContext({ sampleRate: 16000 });
    const src = voice.ctx.createMediaStreamSource(voice.stream), mute = voice.ctx.createGain();
    voice.an = voice.ctx.createAnalyser(); voice.an.fftSize = 512; voice.an.smoothingTimeConstant = .55;
    voice.freq = new Uint8Array(voice.an.frequencyBinCount);
    voice.proc = voice.ctx.createScriptProcessor(1024, 1, 1); mute.gain.value = 0;
    src.connect(voice.an); src.connect(voice.proc); voice.proc.connect(mute); mute.connect(voice.ctx.destination);
    voice.proc.onaudioprocess = e => onChunk(e.inputBuffer.getChannelData(0));
    return true;
  } catch (e) { micClose(); toast('No microphone: ' + (e && e.message || e)); return false; }
}
function micClose() {
  if (voice.proc) voice.proc.onaudioprocess = null;
  if (voice.stream) voice.stream.getTracks().forEach(t => t.stop());
  if (voice.ctx) voice.ctx.close().catch(() => {});
  voice.stream = voice.ctx = voice.an = voice.proc = null; voice.seg = null; voice.pre = []; voice.hot = 0; voice.level = 0;
}
// when speech starts and stops: louder than the room's own noise for a moment, then 0.75 s of quiet
function onChunk(x) {
  const c = new Float32Array(x);
  let s = 0; for (let i = 0; i < c.length; i++) s += c[i] * c[i];
  const rms = Math.sqrt(s / c.length), loud = rms > Math.max(.012, voice.nf * 3.2);
  voice.level += (Math.min(1, rms * 10) - voice.level) * .45;
  if (!voice.seg) {
    if (!loud) voice.nf = voice.nf * .97 + rms * .03;
    voice.pre.push(c); if (voice.pre.length > 5) voice.pre.shift();      // keep the start of the first word
    voice.hot = loud ? voice.hot + 1 : 0;
    if (voice.hot >= 2) { voice.seg = { chunks: voice.pre, quiet: 0 }; voice.pre = []; voice.hot = 0; }
    else if (voice.state === 'listening' && performance.now() > voice.until) { toast('Didn’t hear anything.'); voiceIdle(); }
    return;
  }
  voice.seg.chunks.push(c);
  voice.seg.quiet = loud ? 0 : voice.seg.quiet + 1;
  if (voice.seg.quiet >= 12 || voice.seg.chunks.length * CHUNK_S > 14) { const seg = voice.seg; voice.seg = null; heard(seg); }
}
function pcm64(chunks) {
  const out = new Int16Array(chunks.reduce((n, c) => n + c.length, 0)); let o = 0;
  for (const c of chunks) for (let i = 0; i < c.length; i++) out[o++] = Math.max(-1, Math.min(1, c[i])) * 32767;
  const b = new Uint8Array(out.buffer); let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
  return btoa(s);
}
async function heard(seg) {
  if (seg.chunks.length * CHUNK_S < .45) return;                      // a click, a cough
  const directed = voice.state === 'listening';
  if (!directed && (voice.busy || voice.state !== 'standby')) return;
  if (directed) { voice.state = 'thinking'; if (voiceMode() !== 'wake') micClose(); renderVoice(); }
  voice.busy = true;
  let h;
  try { h = await invoke('voice_hear', { pcm: pcm64(seg.chunks), prompt: directed }); }
  catch (e) { voice.busy = false; if (directed) { toast(String(e)); voiceIdle(); } return; }
  voice.busy = false;
  let text = (h.text || '').trim();
  if (!directed) {                                // waiting for the name: it must open what was said
    const m = WAKE.exec(text); if (!m) return;
    const rest = text.slice(m[0].length).trim();
    if (!wordsOf(rest)) { startListening(); return; }                  // just "Orbis": listening now
    if (!REQUEST.test(rest)) return;                                   // talking about Orbis
    text = rest;
  }
  voiceIdle();
  if (!wordsOf(text) || NOISE.test(text)) { if (directed) toast('Didn’t catch that. Try again.'); return; }
  voiceAct(text);
}
async function startListening() {
  if (voiceMode() === 'off') return;
  if (!voice.installed) { openVoicePrefs(); return; }
  if (voice.state === 'listening') {              // pressed again: that's all
    if (voice.seg) { const seg = voice.seg; voice.seg = null; heard(seg); } else voiceIdle();
    return;
  }
  if (voice.state === 'thinking' || saverOn) return;
  if (!await micOpen()) return;
  voice.state = 'listening'; voice.until = performance.now() + 7000; voice.seg = null; voice.pre = []; voice.hot = 0;
  renderVoice(); invoke('voice_warm');
}
const wakeAllowed = () => voiceMode() === 'wake' && voice.installed && !document.hidden && !saverOn;
function voiceIdle() {
  voice.seg = null;
  if (wakeAllowed()) { voice.state = 'standby'; if (!voice.stream) syncWake(); }
  else { voice.state = 'off'; micClose(); }
  renderVoice();
}
// "Orbis" mode: the mic is on while Orbis is open and on screen, off in the tray, minimised or as screen saver
async function syncWake() {
  if (voice.state === 'listening' || voice.state === 'thinking') return;
  if (wakeAllowed()) {
    if (voice.state === 'standby' && voice.stream) return;
    if (voice.opening) return;
    voice.opening = true; const ok = await micOpen(); voice.opening = false;
    voice.state = ok && wakeAllowed() ? 'standby' : 'off'; if (voice.state === 'off') micClose();
    if (ok) invoke('voice_warm');
  } else if (voice.state === 'standby' || voice.stream) { voice.state = 'off'; micClose(); }
  renderVoice();
}
function renderVoice() {
  const s = voice.state, box = $('q').closest('.search'), mic = $('mic');
  box.classList.toggle('listening', s === 'listening'); box.classList.toggle('thinking', s === 'thinking'); box.classList.toggle('standby', s === 'standby');
  mic.hidden = voiceMode() === 'off'; mic.setAttribute('aria-pressed', String(s === 'listening'));
  $('q').placeholder = s === 'listening' ? 'Listening…' : s === 'thinking' ? 'One moment…' : s === 'standby' ? 'Find · or say “Orbis”' : 'Find';
}

// what was said -> what Orbis does
const setQuery = v => { const q = $('q'); q.focus(); q.value = v; q.dispatchEvent(new Event('input')); };
const RE_YES = /^(yes|yeah|yep|sure|ok|okay|confirm|do it|go ahead|نعم|اي|ايوه|أكيد|اكيد)$/i;
const RE_NO = /^(no|nope|cancel|never ?mind|stop|forget it|لا|الغ|إلغاء|خلاص)$/i;
const SPOKEN = [
  [/^lock( the| my)?( pc| computer| laptop| screen)?$/, 'lock'],
  [/^(go to sleep|sleep( the| my)?( pc| computer| laptop)?|put (the |my )?(pc|computer|laptop) to sleep)$/, 'sleep'],
  [/^(restart|reboot)( the| my)?( pc| computer| laptop)?$/, 'restart'],
  [/^(shut ?down|turn off|power off)( the| my)?( pc| computer| laptop)?$/, 'shutdown'],
  [/^(sign|log) ?(out|off)$/, 'signout'],
  [/^(re-?scan|rescan|re-?index)( the| my)? drives?$/, 'reindex'],
];
async function voiceAct(said) {
  const t = said.trim().replace(/[.!؟?]+$/, '').replace(/^(please|can you|could you|would you|will you)\s+/i, '').replace(/,?\s+please$/i, '').trim();
  const low = t.toLowerCase().replace(/[,]/g, '');
  toast('“' + said.trim() + '”');
  if (armed && RE_YES.test(low)) { const c = COMMANDS.find(x => x.key === armed); if (c && await runCmd(c)) resetAll(); return; }
  if (RE_NO.test(low)) { armed = null; if (hasQuery()) resetAll(); return; }
  const parsed = parseQuery(t);
  if (parsed.mode === 'alarm') { if (await setAlarm(parsed.alarm)) resetAll(); return; }   // spoken: set it straight away
  if (parsed.only || parsed.nl) { setQuery(t); return; }                 // "check my email", "my meetings tomorrow"...
  for (const [re, key] of SPOKEN) if (re.test(low)) {
    const c = COMMANDS.find(x => x.key === key);
    setQuery('> ' + key); clearTimeout(deb); runQuery('> ' + key);    // now, so the wait for "yes" is not undone
    if (await runCmd(c)) resetAll(); else { toast(`Say “yes” to ${c.label.toLowerCase()}, or press Enter`); startListening(); }
    return;
  }
  const th = /^(?:switch to |use |change to )?(?:the )?(\w+) theme$/.exec(low);
  if (th && THEMES[th[1]]) { applyTheme(th[1], true); return; }
  const o = /^(?:open|launch|start|run|افتح|شغل)\s+(?:the\s+|my\s+)?(.+?)(?:\s+(?:app|application|program))?$/i.exec(t);
  if (o) {
    const name = o[1].trim(), ln = name.toLowerCase();
    const ws = wsCmds.find(c => c.ws && [c.ws.toLowerCase(), 'workspace ' + c.ws.toLowerCase(), c.ws.toLowerCase() + ' workspace'].includes(ln));
    if (ws) { runCmd(ws); return; }
    const c = COMMANDS.find(x => !x.confirm && !x.key.startsWith('theme ') && (x.label.toLowerCase() === ln || x.key === ln));
    if (c) { if (await runCmd(c)) toast(c.label); return; }
    let a = []; try { a = await invoke('apps_search', { q: name }); } catch { /* none */ }
    if (a.length) { launch(a[0]); toast('Opening ' + a[0].name); return; }
    setQuery(name); return;                                               // a file or folder: the results, Enter opens
  }
  const f = /^(?:search for|search|find|look for|where is|where's|show me)\s+(.+)$/i.exec(t);
  setQuery(f ? f[1] : t);                                                 // anything else: words to the search box
}

// the settings
async function loadVoice() {
  try { const v = await invoke('voice_status'); voice.installed = v.installed; voice.installing = v.installing; } catch { /* keep */ }
  renderVoicePrefs(); renderVoice(); syncWake();
}
function renderVoicePrefs() {
  const m = voiceMode(), line = $('pvoiceline'); if (!line) return;
  document.querySelectorAll('[data-voice]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.voice === m)));
  if (voice.installing) line.innerHTML = `<span>${esc(voice.msg || 'Installing speech recognition…')}</span><div class="wbar"><i style="width:${voice.pct}%"></i></div>`;
  else if (m !== 'off' && !voice.installed) line.innerHTML = '<span>Voice needs offline speech recognition (about 250 MB, once). Nothing you say leaves this PC.</span><div class="pacts"><button type="button" data-vinstall>INSTALL</button></div>';
  else line.innerHTML = m === 'push' ? '<span>Press</span> Ctrl+Alt+Space <span>anywhere, or the mic in the search box, and speak.</span>'
    : m === 'wake' ? '<span>Say</span> “Orbis” <span>and what you want. The mic is on while Orbis is open on screen; Ctrl+Alt+Space works too.</span>' : '';
}
function openVoicePrefs() { openPrefs('voice'); renderVoicePrefs(); }
function installVoice() { if (voice.installing) return; voice.installing = true; voice.msg = 'Starting…'; voice.pct = 2; invoke('voice_install'); renderVoicePrefs(); }
$('pvoice').onclick = async e => {
  const b = e.target.closest('[data-voice]'); if (!b) return;
  await setPrefs({ voice: b.dataset.voice });
  if (b.dataset.voice !== 'off' && !voice.installed) installVoice();
  if (voiceMode() === 'off' && voice.state !== 'off') { voice.state = 'off'; micClose(); }
  renderVoicePrefs(); renderVoice(); syncWake();
};
$('pvoiceline').addEventListener('click', e => { if (e.target.closest('[data-vinstall]')) installVoice(); });
$('mic').onclick = e => { e.preventDefault(); startListening(); };
listen('voice-ptt', () => startListening());
listen('voice-progress', e => { voice.installing = true; voice.msg = e.payload.msg; voice.pct = e.payload.pct; renderVoicePrefs(); });
listen('voice-done', e => {
  voice.installing = false; voice.installed = !!e.payload.ok;
  toast(e.payload.ok ? 'Voice is ready: press Ctrl+Alt+Space and speak' : 'Voice setup failed: ' + e.payload.error);
  renderVoicePrefs(); renderVoice(); syncWake();
});
document.addEventListener('visibilitychange', () => syncWake());

// the core while Orbis listens: bars all round it follow your voice (low notes at the top, high at the
// bottom, mirrored), a glow breathes with how loud you are; working it out, a bright arc goes round
function drawVoice(b) {
  const on = voice.state === 'listening' || voice.state === 'thinking';
  voice.vis += ((on ? 1 : 0) - voice.vis) * .14;
  if (voice.vis < .01) return;
  const acc = rgbOf(theme.acc), lit = rgbOf(theme.lit), N = voice.bars.length, r0 = b * 1.04, v = voice.vis;
  const live = voice.state === 'listening' && voice.an;
  if (live) voice.an.getByteFrequencyData(voice.freq);
  const glow = g.createRadialGradient(0, 0, b * .3, 0, 0, b * (1.25 + voice.level * .5));
  glow.addColorStop(0, `rgba(${lit},${.16 * v * (.4 + voice.level)})`); glow.addColorStop(1, `rgba(${lit},0)`);
  g.fillStyle = glow; g.beginPath(); g.arc(0, 0, b * (1.25 + voice.level * .5), 0, 6.3); g.fill();
  g.lineCap = 'round'; g.lineWidth = Math.max(1.6, b * .016);
  g.beginPath();
  const now = performance.now() / 1000;
  for (let i = 0; i < N; i++) {
    const k = i < N / 2 ? i : N - 1 - i;                                  // mirrored: both sides alike
    const f = live ? voice.freq[3 + k * 3] / 255 : .12 + .08 * Math.sin(now * 3 + k * .5);   // ~90 Hz to 3.3 kHz
    voice.bars[i] += (f * f * 1.6 - voice.bars[i]) * .4;
    const len = 3 + Math.min(1, voice.bars[i]) * b * .5, a = i / N * Math.PI * 2 - Math.PI / 2;
    g.moveTo(Math.cos(a) * r0, Math.sin(a) * r0); g.lineTo(Math.cos(a) * (r0 + len), Math.sin(a) * (r0 + len));
  }
  g.strokeStyle = `rgba(${acc},${.8 * v})`; g.stroke();
  if (voice.state === 'thinking') {
    const a = now * 5;
    g.beginPath(); g.arc(0, 0, r0 + 4, a, a + 1.3); g.strokeStyle = `rgba(${lit},${.9 * v})`; g.lineWidth = Math.max(2, b * .022); g.stroke();
  }
  g.lineCap = 'butt';
}

// ---------------------------------------------------------------- time travel
// Drag back up to 60 days: the globe glows where files changed that day (the busiest folders named,
// with how many), and the panel lists that day's files, newest first, with changes per hour.
let ttMode = null, ttDeb = null, ttSeq = 0;
const dayStart = d => { const t = new Date(); t.setHours(0, 0, 0, 0); t.setDate(t.getDate() - d); return t; };
const dayName = d => d === 1 ? 'Yesterday' : dayStart(d).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short' });
async function travel(d) {
  clearTimeout(ttDeb);
  if (!d) { leaveTravel(); return; }
  $('ttlab').textContent = dayName(d); $('ttnow').textContent = '◷ ' + (d === 1 ? 'YESTERDAY' : dayStart(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }).toUpperCase());
  ttDeb = setTimeout(async () => {
    const my = ++ttSeq, from = dayStart(d), to = new Date(from); to.setDate(to.getDate() + 1);
    let r; try { r = await invoke('activity', { from: Math.floor(from / 1000), to: Math.floor(to / 1000), tz: -from.getTimezoneOffset() }); } catch (e) { toast(String(e)); return; }
    if (my !== ttSeq) return;
    const counts = new Map(r.folders.map(([id, c]) => [id, c])), top = Math.max(1, ...r.folders.map(f => f[1]));
    const marks = r.folders.map(([id]) => G.get(id)).filter(n => n && n.kind !== K.ROOT && n.kind !== K.DRIVE).slice(0, 10);
    if (hasQuery() || sel) resetAll();
    ttMode = { d, total: r.total, hours: r.hours, counts, marks, folders: r.folders.length, files: r.files.map(makeNameHit) };
    hot = r.folders.map(([id, c]) => G.get(id)).filter(Boolean).slice(0, 40).map(n => ({ n, h: .35 + .65 * Math.log1p(counts.get(n.id)) / Math.log1p(top), ph: hash(n.id, 9) * 6.28 }));
    cursor = 0; renderAll();
  }, 140);
}
function leaveTravel() {
  if (!ttMode && $('ttr').value === '0') return;
  ttMode = null; ttSeq++; $('ttr').value = '0'; $('ttnow').textContent = '◷ NOW'; $('ttlab').textContent = 'Drag back in time';
  dropExtras([]); computeHeat(); renderAll();
}
function renderTravel() {
  const t = ttMode, maxH = Math.max(1, ...t.hours);
  $('rh').textContent = dayName(t.d).toUpperCase();
  $('rmeta').textContent = `${num(t.total)} changes · ${num(t.folders)} folders`;
  rows = t.files;
  if (cursor >= rows.length) cursor = 0;
  $('rlist').innerHTML = `<div class="tth" title="Changes per hour">${t.hours.map((v, i) => `<i style="height:${v ? 8 + 92 * v / maxH : 2}%" title="${String(i).padStart(2, '0')}:00 · ${num(v)}"></i>`).join('')}</div>
    <div class="tthl"><span>00</span><span>06</span><span>12</span><span>18</span><span>24</span></div>`
    + (rows.length ? rows.map((h, i) => nameRow(h, i)).join('') : '<div class="empty">Nothing changed on this day.</div>');
  const cur = $('rlist').querySelector('.cur'); if (cur) cur.scrollIntoView({ block: 'nearest' });
  if (qlOn && rows[cursor] !== qlFor) { if (canQuick(rows[cursor])) openQuick(rows[cursor]); else closeQuick(); }
}
$('ttr').addEventListener('input', e => travel(+e.target.value));
$('ttnow').onclick = () => leaveTravel();

// ---------------------------------------------------------------- news ticker
// Optional, off by default: headlines from your chosen RSS feeds scroll along the bottom, pausing
// under the mouse; a click opens the story in your browser. Fetched only while on, every 15 minutes.
const NEWS_EVERY = 15 * 60 * 1000;
let newsItems = [], newsTimer = null;
const newsOn = () => setting('news', false) && W > 1050;
async function refreshNews() {
  clearTimeout(newsTimer);
  // the main screen keeps no ticker any more: the news is on the other screens (their own card)
  newsItems = []; $('news').hidden = true; return;
  // eslint-disable-next-line no-unreachable
  if (!setting('news', false)) { newsItems = []; $('news').hidden = true; return; }
  try { newsItems = await invoke('news', { feeds: setting('news_feeds', []) }); } catch { /* offline: keep what we had */ }
  renderNews();
  newsTimer = setTimeout(refreshNews, NEWS_EVERY);
}
function renderNews() {
  const t = $('ntrack');
  $('news').hidden = !setting('news', false) || !newsItems.length;
  if ($('news').hidden) return;
  const one = newsItems.map((n, i) => `<a href="#" data-news="${i}" dir="auto"><i>${esc(n.source)}</i>${esc(n.title)}</a><span class="nsep">•</span>`).join('');
  t.innerHTML = one + one;                       // twice, so the loop is seamless
  requestAnimationFrame(() => { t.style.animationDuration = Math.max(60, t.scrollWidth / 2 / 26) + 's'; });   // ~26 px a second: time to read
}
$('ntrack').addEventListener('click', e => {
  const n = e.target.closest('[data-news]'); if (!n) return;
  e.preventDefault(); invoke('open_link', { url: newsItems[+n.dataset.news].link }).catch(err => toast(String(err)));
});
function renderFeeds() {
  const on = setting('news', false), feeds = setting('news_feeds', []);
  $('pnews').setAttribute('aria-pressed', String(on));
  $('pfeeds').innerHTML = !on ? '' : `<div class="feeds">${feeds.map((f, i) => `<span class="feed" title="${esc(f)}">${esc(hostName(f))}<button type="button" data-rmfeed="${i}" aria-label="Remove ${esc(f)}">×</button></span>`).join('')}</div>
    <div class="wkey"><input id="feedurl" placeholder="Add a feed: https://…/rss" spellcheck="false" autocomplete="off"><button type="button" data-addfeed>ADD</button></div>`;
}
const hostName = u => { try { return new URL(u).hostname.replace(/^(www|feeds|rss)\./, ''); } catch { return u; } };
async function addFeed() {
  const url = $('feedurl').value.trim(); if (!url) return;
  const btn = $('pfeeds').querySelector('[data-addfeed]'); btn.textContent = 'CHECKING…'; btn.disabled = true;
  try {
    const name = await invoke('check_feed', { url });
    await setPrefs({ news_feeds: [...setting('news_feeds', []).filter(f => f !== url), url] });
    toast(`Added ${name}`); refreshNews();
  } catch (e) { toast(String(e)); btn.textContent = 'ADD'; btn.disabled = false; }
}
$('pnews').onclick = () => setPrefs({ news: !setting('news', false) }).then(() => { refreshNews(); if (drift.on) fitGlobe(); });
$('pfeeds').addEventListener('click', e => {
  const r = e.target.closest('[data-rmfeed]');
  if (r) { setPrefs({ news_feeds: setting('news_feeds', []).filter((_, i) => i !== +r.dataset.rmfeed) }).then(refreshNews); return; }
  if (e.target.closest('[data-addfeed]')) addFeed();
});
$('pfeeds').addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.id === 'feedurl') { e.preventDefault(); addFeed(); } });

// ---------------------------------------------------------------- workspaces
// What you open together, opened together: "> ws <name>". Orbis suggests groups from what you open
// from it; "+ WORKSPACE" on a selected file or folder adds it to one.
let wsd = null;
const wsKindLabel = { file: 'FILE', folder: 'FOLDER', vscode: 'VS CODE', app: 'APP' };
async function openWs() {
  $('pop').hidden = true; $('gear').setAttribute('aria-expanded', 'false');
  try { wsd = await invoke('workspaces'); } catch (e) { toast(String(e)); return; }
  renderWs(); $('wsd').hidden = false;
}
function renderWs() {
  const item = (w, i, k, own) => `<span class="wsi" title="${esc(i.target)}"><i>${wsKindLabel[i.kind] || i.kind}</i>${esc(i.name)}${own ? `<button type="button" data-wsrm="${k}" data-wsname="${esc(w.name)}" aria-label="Remove ${esc(i.name)}">×</button>` : ''}</span>`;
  $('wsbox').innerHTML = `<h1 id="wsT">WORKSPACES</h1>
    <p class="lead">Things you open together, opened together: type <b>&gt; ws</b> and the name. Add a file or folder with <b>+ WORKSPACE</b> on a selected result.</p>
    ${wsd.suggested.length ? `<div class="rcs"><div class="rcsh"><b>Suggested</b><span>Opened together more than once</span></div>
      ${wsd.suggested.map((w, k) => `<div class="rcg"><div class="rcgh"><b dir="auto">${esc(w.name)}</b><button type="button" data-wssave="${k}">SAVE</button></div><div class="wsl">${w.items.map((i, n) => item(w, i, n, false)).join('')}</div></div>`).join('')}</div>` : ''}
    <div class="rcs"><div class="rcsh"><b>Yours</b><span>${wsd.saved.length ? '' : 'None yet'}</span></div>
      ${wsd.saved.map(w => `<div class="rcg"><div class="rcgh"><b dir="auto">${esc(w.name)}</b><small>${w.items.length} item${w.items.length === 1 ? '' : 's'}</small>
        <button type="button" data-wsopen="${esc(w.name)}">OPEN</button><button type="button" data-wsdel="${esc(w.name)}">DELETE</button></div>
        <div class="wsl">${w.items.map((i, n) => item(w, i, n, true)).join('') || '<small>Empty: add files or folders with + WORKSPACE.</small>'}</div></div>`).join('')}</div>
    <div class="add"><input id="wsnew" placeholder="New workspace name, e.g. GPS" spellcheck="false" autocomplete="off"><button type="button" data-wsnew>CREATE</button></div>
    <div class="acts2"><button type="button" data-wsclose>CLOSE</button></div>`;
}
async function wsSave(ws) { try { await invoke('save_workspace', { ws }); wsd = await invoke('workspaces'); loadWsCmds(); if (!$('wsd').hidden) renderWs(); } catch (e) { toast(String(e)); } }
$('pws').onclick = openWs;
$('wsd').addEventListener('click', async e => {
  if (!wsd) return;
  const t = e.target, g = s => t.closest(s);
  if (g('[data-wsclose]')) { $('wsd').hidden = true; return; }
  if (g('[data-wssave]')) { const w = wsd.suggested[+g('[data-wssave]').dataset.wssave]; await wsSave(w); toast(`Saved ${w.name}`); return; }
  if (g('[data-wsopen]')) { const name = g('[data-wsopen]').dataset.wsopen; try { const n = await invoke('open_workspace', { name }); toast(`Opened ${name} · ${n} item${n === 1 ? '' : 's'}`); } catch (err) { toast(String(err)); } return; }
  if (g('[data-wsdel]')) { await invoke('delete_workspace', { name: g('[data-wsdel]').dataset.wsdel }).catch(err => toast(String(err))); wsd = await invoke('workspaces'); loadWsCmds(); renderWs(); return; }
  if (g('[data-wsrm]')) { const b = g('[data-wsrm]'), w = wsd.saved.find(x => x.name === b.dataset.wsname); if (w) await wsSave({ name: w.name, items: w.items.filter((_, n) => n !== +b.dataset.wsrm) }); return; }
  if (g('[data-wsnew]')) { const name = $('wsnew').value.trim(); if (name) await wsSave({ name, items: [] }); }
});
$('wsd').addEventListener('keydown', e => { if (e.key === 'Escape') { $('wsd').hidden = true; e.stopPropagation(); } if (e.key === 'Enter' && e.target.id === 'wsnew') { e.preventDefault(); $('wsd').querySelector('[data-wsnew]').click(); } });
// "+ WORKSPACE" on a selected file or folder
async function addToWorkspace(h, how) {
  const path = hitPath(h); if (!path) return;
  let o; try { o = await invoke('workspaces'); } catch { return; }
  const box = $('detail').querySelector('.wspick');
  const isDir = h.kind !== K.FILE;
  box.innerHTML = `<select id="wspickname">${o.saved.map(w => `<option>${esc(w.name)}</option>`).join('')}<option value="">New workspace…</option></select>
    <input id="wspicknew" placeholder="Name" spellcheck="false" ${o.saved.length ? 'hidden' : ''}>
    ${isDir ? '<label><input type="checkbox" id="wspickcode"> in VS Code</label>' : ''}<button type="button" id="wspickgo">ADD</button>`;
  const sel = $('wspickname'); if (!o.saved.length) sel.value = '';
  sel.onchange = () => { $('wspicknew').hidden = !!sel.value; };
  $('wspickgo').onclick = async () => {
    const name = sel.value || $('wspicknew').value.trim(); if (!name) { toast('Give the workspace a name'); return; }
    const w = o.saved.find(x => x.name === name) || { name, items: [] };
    const kind = !isDir ? 'file' : $('wspickcode') && $('wspickcode').checked ? 'vscode' : 'folder';
    if (!w.items.some(i => i.kind === kind && i.target.toLowerCase() === path.toLowerCase())) w.items.push({ kind, target: path, name: h.name });
    await wsSave(w); box.innerHTML = ''; toast(`Added to ${name}`);
  };
}

// ---------------------------------------------------------------- reclaim space
// Copies of the same folder or file, big files untouched for a year, old installers in Downloads.
// Nothing is ticked for you; what you tick goes to the Recycle Bin after a second click.
let rc = null;
async function openReclaim() {
  $('pop').hidden = true; $('gear').setAttribute('aria-expanded', 'false');
  rc = { r: null, picked: new Set(), armed: false };
  $('reclaimbox').innerHTML = '<h1 id="rcT">RECLAIM SPACE</h1><p class="lead">Looking for copies, forgotten big files and old installers…</p>';
  $('reclaim').hidden = false;
  try { rc.r = await invoke('reclaim_report'); } catch (e) { toast(String(e)); $('reclaim').hidden = true; rc = null; return; }
  renderReclaim();
}
const rcSize = p => rc.r && [...rc.r.dup_folders, ...rc.r.dup_files].flatMap(g => g.items).concat(rc.r.big_old, rc.r.installers).find(x => x.path === p);
function renderReclaim() {
  const r = rc.r, P = rc.picked;
  const sel = [...P].reduce((s, p) => s + ((rcSize(p) || {}).size || 0), 0);
  const row = (p, note) => `<label class="rci"><input type="checkbox" data-rc="${esc(p.path)}"${P.has(p.path) ? ' checked' : ''}>
    <span><b dir="auto" title="${esc(p.path)}">${esc(shortPath(p.path))}</b><small>${fmt(p.size)} · ${day(p.mtime)}${note ? ' · ' + note : ''}</small></span>
    <button type="button" data-rcshow="${esc(p.path)}" title="Show in Explorer">FOLDER</button></label>`;
  const groups = (list, what) => list.map(g => `<div class="rcg"><div class="rcgh"><b dir="auto">${esc(g.name)}</b><small>${g.items.length} ${what} of ${fmt(g.size)} · ${fmt(g.wasted)} to free</small></div>
    ${g.items.map((p, i) => row(p, i === 0 ? 'newest' : '')).join('')}</div>`).join('');
  const sec = (key, title, why, body, n, extra) => n ? `<div class="rcs"><div class="rcsh"><b>${title}</b><span>${why}</span>${extra ? `<button type="button" data-rcpick="${key}">${extra}</button>` : ''}</div>${body}</div>` : '';
  $('reclaimbox').innerHTML = `<h1 id="rcT">RECLAIM SPACE</h1>
    <p class="lead">${r.total ? `Up to <b>${fmt(r.total)}</b> could be freed from copies and old installers. Big untouched files are listed for you to review.` : 'No copies or old installers found.'} Tick what you want gone: it goes to the Recycle Bin, so you can still bring it back.</p>
    ${sec('dupf', 'Duplicate folders', 'Same name, size and contents in several places', groups(r.dup_folders, 'copies'), r.dup_folders.length, 'TICK EXTRA COPIES')}
    ${sec('dupfi', 'Duplicate files', 'Same file in several places (contents compared)', groups(r.dup_files, 'copies'), r.dup_files.length, 'TICK EXTRA COPIES')}
    ${sec('big', 'Big files untouched for a year', 'Over 500 MB, not changed in 12 months', r.big_old.map(p => row(p)).join(''), r.big_old.length)}
    ${sec('inst', 'Old installers', 'Setup files, disk images and archives in Downloads, over a month old', r.installers.map(p => row(p)).join(''), r.installers.length, 'TICK ALL')}
    <div class="acts2"><span class="rcsum">${P.size ? `${P.size} ticked · ${fmt(sel)}` : 'Nothing ticked'}</span><button type="button" data-rcact="close">CLOSE</button>
      <button type="button" class="pri${rc.armed ? ' danger' : ''}" data-rcact="go"${P.size ? '' : ' disabled'}>${rc.armed ? `CLICK AGAIN TO MOVE ${fmt(sel)} TO THE RECYCLE BIN` : 'MOVE TO RECYCLE BIN'}</button></div>`;
}
$('preclaim').onclick = openReclaim;
$('reclaim').addEventListener('change', e => { const c = e.target.closest('[data-rc]'); if (!c || !rc) return; if (c.checked) rc.picked.add(c.dataset.rc); else rc.picked.delete(c.dataset.rc); rc.armed = false; renderReclaim(); });
$('reclaim').addEventListener('click', async e => {
  if (!rc || !rc.r) return;
  const show = e.target.closest('[data-rcshow]'); if (show) { e.preventDefault(); act('reveal_item', { path: show.dataset.rcshow }); return; }
  const pick = e.target.closest('[data-rcpick]');
  if (pick) {
    const k = pick.dataset.rcpick, r = rc.r;
    if (k === 'dupf' || k === 'dupfi') (k === 'dupf' ? r.dup_folders : r.dup_files).forEach(g => g.items.slice(1).forEach(p => rc.picked.add(p.path)));   // keep the newest copy
    else r.installers.forEach(p => rc.picked.add(p.path));
    rc.armed = false; renderReclaim(); return;
  }
  const a = e.target.closest('[data-rcact]'); if (!a) return;
  if (a.dataset.rcact === 'close') { $('reclaim').hidden = true; rc = null; return; }
  if (!rc.armed) { rc.armed = true; renderReclaim(); return; }
  a.disabled = true; a.textContent = 'MOVING…';
  try {
    const out = await invoke('recycle_items', { paths: [...rc.picked] });
    toast(`Moved ${out.done} to the Recycle Bin · ${fmt(out.freed)} freed${out.failed.length ? ` · ${out.failed.length} could not be moved` : ''}`);
  } catch (err) { toast(String(err)); }
  openReclaim();
});
$('reclaim').addEventListener('keydown', e => { if (e.key === 'Escape') { $('reclaim').hidden = true; rc = null; e.stopPropagation(); } });

// ---------------------------------------------------------------- what Orbis searches
// File types that show in results (instant) and places the scan leaves out (a re-scan). The choices
// and the places as they are on this PC come from Rust (scope_options).
let scope = null;
async function openScope() {
  let o, drives = []; try { [o, drives] = await Promise.all([invoke('scope_options'), invoke('drive_list').catch(() => [])]); } catch (e) { toast(String(e)); return; }
  const S = st.settings;
  scope = { o, all: !!S.all_types, types: new Set(S.types), places: new Set(S.skip_places), custom: [...S.skip_custom],
    before: JSON.stringify([...S.skip_places].sort()) + JSON.stringify(S.skip_custom),
    drives, dchoice: new Map(drives.map(d => [d.volume, d.choice])) };
  $('pop').hidden = true; $('gear').setAttribute('aria-expanded', 'false');
  renderScope(); $('scope').hidden = false;
}
function renderScope() {
  const s = scope, o = s.o, known = new Set(o.groups.flatMap(g => g.exts)), off = s.all ? ' disabled' : '';
  const own = [...s.types].filter(e => !known.has(e)).sort();
  const grp = g => {
    const on = g.exts.filter(e => s.types.has(e)).length;
    return `<div class="sgrp${s.all ? ' off' : ''}"><div class="sgh"><b>${esc(g.label)}</b><span>${on} of ${g.exts.length}</span>
      <button type="button" class="sw2" role="switch" aria-checked="${on === g.exts.length}" aria-label="${esc(g.label)}" data-grp="${g.key}"${off}></button></div>
      <div class="exts">${g.exts.map(e => `<button type="button" class="ext" aria-pressed="${s.types.has(e)}" data-ext="${e}"${off}>${e}</button>`).join('')}</div></div>`;
  };
  $('scopebox').innerHTML = `
    <h1 id="scT">WHAT ORBIS SEARCHES</h1>
    <p class="lead">Leave out the file types you never look for and the system folders full of program files. Fewer results, and the right ones.</p>
    <div class="opt"><b>Only these file types</b><button type="button" class="sw2 ctl" role="switch" aria-checked="${!s.all}" data-all></button>
      <small>${s.all ? 'Off: every file type shows in results.' : 'Only the types below show in results. Folders always show, and type:xyz in the search box still finds any type.'}</small></div>
    <div class="sgrid">${o.groups.map(grp).join('')}
      <div class="sgrp${s.all ? ' off' : ''}"><div class="sgh"><b>Your own types</b><span>${own.length}</span></div>
        <div class="exts">${own.map(e => `<span class="ext own">${esc(e)}<button type="button" data-rmext="${esc(e)}" aria-label="Remove ${esc(e)}"${off}>×</button></span>`).join('')}
          <span class="addx"><input id="scext" placeholder="e.g. sldprt, .cr2" spellcheck="false" autocomplete="off"${off}><button type="button" data-addext${off}>ADD</button></span></div></div></div>
    <div class="opt"><b>Places to leave out</b><span></span>
      <small>These folders stay out of the map and your results. Leaving one out removes it from the index straight away, with no re-scan; taking one back in reads only that folder. The Recycle Bin and System Volume Information are always left out.</small></div>
    <div class="plist">${o.places.map(p => `<label class="place"><input type="checkbox" data-place="${p.key}"${s.places.has(p.key) ? ' checked' : ''}><span><b>${esc(p.label)}</b><small>${esc(p.paths.join(' · ') || 'not on this PC')}</small></span></label>`).join('')}
      ${s.custom.map((c, i) => `<div class="place own"><span><b>${esc(c)}</b><small>your folder</small></span><button type="button" data-rmplace="${i}" aria-label="Stop leaving out ${esc(c)}">×</button></div>`).join('')}</div>
    <div class="add"><input id="scplace" placeholder="Leave out another folder, e.g. D:\\Games" spellcheck="false" autocomplete="off"><button type="button" data-addplace>ADD</button></div>
    ${s.drives.length ? `<div class="opt"><b>Drives you've plugged in</b><span></span>
      <small>USB drives and SD cards, the latest first. On the map: read whenever it is plugged in. Ask: Orbis asks the next time. Never: left out without asking.</small></div>
    <div class="dlog">${s.drives.map((d, i) => {
      const c = s.dchoice.get(d.volume), now = c === true ? 'map' : c === false ? 'never' : 'ask';
      const info = [d.label ? d.model : '', fmt(d.total), d.bus, d.present ? 'plugged in now' : 'last seen ' + ago(d.last).toLowerCase()].filter(Boolean).join(' · ');
      return `<div class="dlrow"><span><b dir="auto">${esc(d.name)} ${esc(d.label || d.model || 'Untitled')}</b><small>${esc(info)}</small></span>
        ${d.present && ejectable.has(d.name.toUpperCase()) ? `<button type="button" class="dlej" data-ej="${esc(d.name)}" title="Safely remove ${esc(d.name)}">EJECT</button>` : ''}
        <div class="seg dlseg">${[['map', 'ON THE MAP'], ['ask', 'ASK'], ['never', 'NEVER']].map(([k, l]) => `<button type="button" data-dl="${i}" data-dlv="${k}" aria-pressed="${now === k}">${l}</button>`).join('')}</div></div>`;
    }).join('')}</div>` : ''}
    <div class="acts2"><button type="button" data-scope="cancel">CANCEL</button><button type="button" class="pri" data-scope="apply">APPLY</button></div>`;
}
function addExts() {
  const box = $('scext'), raw = box.value.trim();
  const v = raw.toLowerCase().split(/[\s,;]+/).map(x => x.replace(/^\*?\./, '')).filter(x => /^[a-z0-9_+-]{1,12}$/.test(x));
  if (raw && !v.length) { toast('Type an extension, like sldprt or .cr2'); return; }
  v.forEach(x => scope.types.add(x)); renderScope(); $('scext').focus();
}
async function addPlace() {
  const raw = $('scplace').value.trim(); if (!raw) return;
  try {
    const p = await invoke('check_folder', { path: raw });
    if (!scope.custom.some(c => c.toLowerCase() === p.toLowerCase())) scope.custom.push(p);
    renderScope(); $('scplace').focus();
  } catch (e) { toast(String(e)); }
}
async function applyScope() {
  const s = scope, places = [...s.places].sort(), moved = JSON.stringify(places) + JSON.stringify(s.custom) !== s.before;
  await setPrefs({ all_types: s.all, types: [...s.types].sort(), skip_places: places, skip_custom: s.custom });
  for (const d of s.drives.filter(d => s.dchoice.get(d.volume) !== d.choice)) {
    await invoke('drive_set', { volume: d.volume, choice: s.dchoice.get(d.volume) ?? null }).catch(e => toast(String(e)));
  }
  $('scope').hidden = true; scope = null;
  toast(moved ? 'Saved. Updating the index…' : 'Saved');
  if (hasQuery()) runQuery($('q').value);
}
$('pscope').onclick = openScope;
$('scope').addEventListener('click', e => {
  const s = scope; if (!s) return;
  const t = e.target;
  const ej = t.closest('[data-ej]'); if (ej) { ejectDrive(ej.dataset.ej); return; }
  if (t.closest('[data-all]')) { s.all = !s.all; renderScope(); return; }
  const g = t.closest('[data-grp]');
  if (g) { if (g.disabled) return; const grp = s.o.groups.find(x => x.key === g.dataset.grp), full = grp.exts.every(x => s.types.has(x)); grp.exts.forEach(x => full ? s.types.delete(x) : s.types.add(x)); renderScope(); return; }
  const x = t.closest('[data-ext]');
  if (x) { if (x.disabled) return; const v = x.dataset.ext; if (s.types.has(v)) s.types.delete(v); else s.types.add(v); renderScope(); return; }
  const rx = t.closest('[data-rmext]'); if (rx) { s.types.delete(rx.dataset.rmext); renderScope(); return; }
  if (t.closest('[data-addext]')) { addExts(); return; }
  const rp = t.closest('[data-rmplace]'); if (rp) { s.custom.splice(+rp.dataset.rmplace, 1); renderScope(); return; }
  const dl = t.closest('[data-dl]');
  if (dl) { const v = dl.dataset.dlv; s.dchoice.set(s.drives[+dl.dataset.dl].volume, v === 'map' ? true : v === 'never' ? false : null); renderScope(); return; }
  if (t.closest('[data-addplace]')) { addPlace(); return; }
  const act = t.closest('[data-scope]'); if (!act) return;
  if (act.dataset.scope === 'cancel') { $('scope').hidden = true; scope = null; } else applyScope();
});
$('scope').addEventListener('change', e => { const c = e.target.closest('[data-place]'); if (c && scope) { if (c.checked) scope.places.add(c.dataset.place); else scope.places.delete(c.dataset.place); } });
$('scope').addEventListener('keydown', e => {
  if (e.key === 'Escape') { $('scope').hidden = true; scope = null; e.stopPropagation(); return; }
  if (e.key !== 'Enter') return;
  if (e.target.id === 'scext') { e.preventDefault(); addExts(); }
  else if (e.target.id === 'scplace') { e.preventDefault(); addPlace(); }
});

// ---------------------------------------------------------------- first-run setup
// Orbis looks at the PC and suggests settings: motion, effects, live activity, search by meaning
// (and where it runs), drives and document folders. Everything stays changeable in the popover.
let profile = null, wiz = null, engineMsg = '', enginePct = 0;
function recommend(p) {
  const tier = p.ram_gb >= 15 && p.cores >= 8 ? 'high' : p.ram_gb >= 7.5 && p.cores >= 4 ? 'mid' : 'low';
  const semOk = p.arch === 'x86_64';
  return {
    tier, semOk,
    fps: tier === 'low' ? '30' : p.battery ? 'auto' : '60',
    visuals: tier === 'low' || !GLP ? 'lite' : 'full',
    live: tier !== 'low',
    semantic: semOk && p.ram_gb >= 7.5,
    sem_device: p.npu_usable ? 'NPU' : p.intel_gpu ? 'GPU' : 'CPU',
  };
}
// what this PC can run smoothly. Hardware sets the first limits; the smoothness guard (below) adds
// its own when the PC turns out slower than its specs suggest (settings.perf_cap).
let caps = { fps60: true, full: true, sem: true, why: {} };
function computeCaps(hwOnly) {
  const p = profile; if (!p) return caps;
  const R = recommend(p), cap = hwOnly ? 0 : setting('perf_cap', 0), soft = !GLP || GL_SOFT;
  const c = {
    fps60: R.tier !== 'low' && cap < 1,
    full: !soft && R.tier !== 'low' && cap < 2,
    sem: R.semOk && p.ram_gb >= 7.5,
    why: {
      fps60: R.tier === 'low' ? `This PC (${p.cores} threads, ${p.ram_gb} GB) stays smooth at 30 fps.` : cap >= 1 ? 'This PC could not keep 60 fps smooth, so Orbis runs at 30.' : '',
      full: soft ? 'Your graphics run without hardware acceleration, so Orbis uses lite effects.' : R.tier === 'low' ? 'Full effects need more memory and processor power than this PC has.'
        : cap >= 2 ? 'This PC could not keep the full effects smooth, so Orbis uses lite effects.' : '',
      sem: !R.semOk ? 'Needs a 64-bit Intel or AMD processor.' : p.ram_gb < 7.5 ? `Needs 8 GB of memory; this PC has ${p.ram_gb} GB.` : '',
    },
  };
  if (!hwOnly) caps = c;
  return c;
}
// settings saved on another PC, or before a driver change, are brought within these limits
async function clampToCaps() {
  const patch = {};
  if (!caps.fps60 && setting('fps', 'auto') !== '30') patch.fps = '30';
  if (!caps.full && setting('visuals', 'full') !== 'lite') patch.visuals = 'lite';
  if (!caps.sem && setting('semantic', false)) patch.semantic = false;
  if (Object.keys(patch).length) await setPrefs(patch);
}
// the screen saver runs as smooth as Orbis does (it used to drop to 30)
const fpsTarget = () => {
  if (!caps.fps60) return 30;
  const f = setting('fps', 'auto');
  return f === '30' || (f === 'auto' && onBattery()) ? 30 : 60;
};
// the smoothness guard: if Orbis keeps missing its frame rate for half a minute while it has the screen
// to itself (and the PC isn't busy with other work), it steps down: 60 fps -> 30 fps -> lite effects
const perf = { t0: 0, n: 0, prev: 0, bad: 0 };
function perfSample(now) {
  if (!perf.t0 || now - perf.prev > 400) { perf.t0 = now; perf.n = 0; perf.prev = now; return; }   // a pause is not slowness
  perf.prev = now; perf.n++;
  if (now - perf.t0 < 10000) return;
  const got = perf.n * 1000 / (now - perf.t0), want = fpsTarget();
  perf.t0 = now; perf.n = 0;
  const fair = T > 20 && (document.hasFocus() || saverOn) && stats && stats.cpu < 85 && profile && $('wiz').hidden;
  if (!fair) { perf.bad = 0; return; }
  perf.bad = got < want * .7 ? perf.bad + 1 : 0;
  if (perf.bad >= 3) { perf.bad = 0; stepDown(); }
}
async function stepDown() {
  const cap = setting('perf_cap', 0);
  if (fpsTarget() === 60 && cap < 1) { await setPrefs({ perf_cap: 1, fps: '30' }); toast('Orbis switched to 30 fps to stay smooth on this PC'); }
  else if (!lite() && cap < 2) { await setPrefs({ perf_cap: 2, fps: '30', visuals: 'lite' }); toast('Orbis switched to lite effects to stay smooth on this PC'); }
  computeCaps();
}
async function openSetup(first) {
  try { profile = await invoke('system_profile'); } catch (e) { toast(String(e)); return; }
  const S = st.settings, R = recommend(profile), installed = !!(st.sem && st.sem.available), hw = computeCaps(true);
  const defaults = profile.user_folders.filter(f => /\\(desktop|documents|downloads)$/i.test(f));
  wiz = {
    first, R, installed,
    fps: first ? R.fps : S.fps, visuals: first ? R.visuals : S.visuals, live: first ? R.live : S.live,
    semantic: first ? (installed ? S.semantic || R.semantic : R.semantic) : S.semantic && installed,
    sem_device: S.sem_device === 'auto' ? R.sem_device : S.sem_device,
    drives: S.drives.length ? [...S.drives] : profile.drives.map(d => d.name),
    doc_roots: S.doc_roots.length ? [...S.doc_roots] : defaults,
    autostart: !!st.autostart, saver: !!S.saver, hw,
  };
  if (!hw.fps60) wiz.fps = '30';
  if (!hw.full) wiz.visuals = 'lite';
  if (!hw.sem) wiz.semantic = false;
  renderWiz();
  $('wiz').hidden = false;
}
function renderWiz() {
  const p = profile, w = wiz, R = w.R, rec = ok => ok ? '<span class="rec">RECOMMENDED</span>' : '';
  const sw = (key, on, dis) => `<button type="button" class="sw2 ctl" role="switch" aria-checked="${on}" data-sw="${key}"${dis ? ' disabled' : ''}></button>`;
  const hw = w.hw, semWhy = !hw.sem ? `Not available on this PC: ${hw.why.sem}`
    : p.npu_usable ? `Runs on your ${esc(p.npus[0])} — the processor stays free while it reads and searches.`
    : p.intel_gpu ? 'No AI accelerator (NPU) here, so it runs on the Intel graphics. Reading documents takes a little longer.'
    : 'No AI accelerator (NPU) here, so it runs on the processor. Reading documents takes longer the first time.';
  const dl = w.installed ? '' : ' Needs a one-time download of about 1.1 GB (a private Python, OpenVINO and the language model).';
  $('wizbox').innerHTML = `
    <h1 id="wizT">${w.first ? 'WELCOME TO ORBIS' : 'SETUP'}</h1>
    <p class="lead">Orbis looked at this PC and suggests the settings below. Everything stays on this computer, and you can change any of it later from the palette menu.</p>
    <div class="pc">
      <span>Processor</span><b>${esc(p.cpu)} · ${p.cores} threads</b>
      <span>Memory</span><b>${p.ram_gb} GB</b>
      <span>Graphics</span><b>${esc(p.gpus.join(' · ') || 'unknown')}${GLP ? '' : ' (no WebGL — lite effects)'}</b>
      <span>AI accelerator</span><b>${esc(p.npus.join(' · ') || 'none')}</b>
      <span>Windows</span><b>${esc(p.os)} · ${esc(p.arch)}${p.battery ? ' · laptop' : ''}</b>
    </div>
    <div class="opt"><b>Motion ${rec(w.fps === R.fps)}</b>
      <select class="ctl" data-sel="fps"><option value="60"${hw.fps60 ? '' : ' disabled'}>Smooth · 60 fps</option><option value="auto"${hw.fps60 ? '' : ' disabled'}>Automatic · 60 plugged in, 30 on battery</option><option value="30">Eco · 30 fps</option></select>
      <small>${!hw.fps60 ? esc(hw.why.fps60) : p.battery ? 'Saves battery when unplugged, full smoothness when plugged in.' : 'This PC has power to spare.'} If Orbis can't keep it smooth, it steps down by itself.</small></div>
    <div class="opt"><b>Visual effects ${rec(w.visuals === R.visuals)}</b>
      <select class="ctl" data-sel="visuals"><option value="full"${hw.full ? '' : ' disabled'}>Full · glows and landmarks</option><option value="lite">Lite · the map and the core only</option></select>
      <small>${!hw.full ? esc(hw.why.full) : 'Your graphics handle the full look easily.'}</small></div>
    <div class="opt"><b>Live activity ${rec(w.live === R.live)}</b>${sw('live', w.live)}
      <small>Folders light up when files change in them. Windows sends the notifications, so it costs almost nothing.</small></div>
    <div class="opt"><b>Search by meaning ${rec(w.semantic === R.semantic && hw.sem)}</b>${sw('semantic', w.semantic, !hw.sem)}
      <small>Find documents by describing them when you don't remember the name — in English, Arabic and about 100 other languages. ${semWhy}${dl}</small>
      ${w.semantic && hw.sem ? `<select data-sel="sem_device" style="grid-column:1;justify-self:start;margin-top:6px">
        ${p.npu_usable ? '<option value="NPU">Run on the NPU</option>' : ''}${p.intel_gpu ? '<option value="GPU">Run on the Intel GPU</option>' : ''}<option value="CPU">Run on the processor</option></select>` : ''}
      ${w.installing ? `<div class="bar"><i style="width:${enginePct}%"></i></div><small style="grid-column:1 / span 2">${esc(engineMsg)}</small>` : ''}</div>
    ${w.semantic && hw.sem ? `<div class="opt"><b>Folders to read documents from</b><span></span>
      <small>PDF, Word, Excel, PowerPoint and text files in these folders (and their subfolders).</small>
      <div class="chips">${w.doc_roots.map((d, i) => `<span>${esc(d)}<button type="button" data-rmroot="${i}" aria-label="Remove ${esc(d)}">×</button></span>`).join('') || '<span>none</span>'}</div>
      <div class="add"><input id="wizroot" placeholder="Add a folder, e.g. D:\\Work" spellcheck="false"><button type="button" data-addroot>ADD</button></div></div>` : ''}
    <div class="opt"><b>Drives on the map</b><span></span>
      <small>Orbis maps every folder on these drives. Windows' own folders and app caches are always left out.</small>
      <div class="chips">${p.drives.map(d => `<label><input type="checkbox" data-drive="${esc(d.name)}"${w.drives.includes(d.name) ? ' checked' : ''}>${esc(d.name)} · ${fmt(d.total)}${d.system ? ' · Windows' : ''}</label>`).join('')}</div></div>
    <div class="opt"><b>Start with Windows</b>${sw('autostart', w.autostart)}
      <small>Open Orbis full screen when you sign in.</small></div>
    <div class="opt"><b>Screen saver</b>${sw('saver', w.saver)}
      <small>When the PC sits idle, Orbis takes over the screen: it catches up on indexing, then shows the time and the PC's health (processor, memory, drives).</small></div>
    <div class="acts2">${w.first ? '<button type="button" data-wiz="skip">SKIP</button>' : '<button type="button" data-wiz="skip">CANCEL</button>'}<button type="button" class="pri" data-wiz="apply">${w.installing ? 'CLOSE' : 'APPLY'}</button></div>`;
  $('wizbox').querySelectorAll('[data-sel]').forEach(x => { x.value = w[x.dataset.sel]; });
}
$('wiz').addEventListener('click', async e => {
  const w = wiz; if (!w) return;
  const t = e.target;
  const swb = t.closest('[data-sw]'); if (swb && !swb.disabled) { w[swb.dataset.sw] = !w[swb.dataset.sw]; renderWiz(); return; }
  const rm = t.closest('[data-rmroot]'); if (rm) { w.doc_roots.splice(+rm.dataset.rmroot, 1); renderWiz(); return; }
  if (t.closest('[data-addroot]')) { const v = $('wizroot').value.trim().replace(/[\\/]+$/, ''); if (v && !w.doc_roots.includes(v)) w.doc_roots.push(v); renderWiz(); return; }
  const dr = t.closest('[data-drive]');
  if (dr) { const d = dr.dataset.drive; w.drives = dr.checked ? [...new Set([...w.drives, d])] : w.drives.filter(x => x !== d); if (!w.drives.length) { w.drives = [d]; dr.checked = true; } return; }
  const act = t.closest('[data-wiz]'); if (!act) return;
  if (act.dataset.wiz === 'skip' || w.installing) {
    if (w.first) await setPrefs({ setup_done: true });
    $('wiz').hidden = true; return;
  }
  const allDrives = profile.drives.map(d => d.name), needInstall = w.semantic && !w.installed && w.hw.sem;
  await setPrefs({
    fps: w.fps, visuals: w.visuals, live: w.live, sem_device: w.sem_device, doc_roots: w.doc_roots, setup_done: true, saver: w.saver, perf_cap: 0,
    semantic: w.semantic && w.installed, drives: w.drives.length === allDrives.length ? [] : w.drives,
  });
  if (w.autostart !== !!st.autostart) { try { await invoke('set_autostart', { on: w.autostart }); } catch (err) { toast(String(err)); } }
  computeCaps();
  if (needInstall) { w.installing = true; engineMsg = 'Starting…'; enginePct = 2; renderWiz(); invoke('install_engine'); return; }
  $('wiz').hidden = true; toast('Settings saved');
});
$('wiz').addEventListener('change', e => { const x = e.target.closest('[data-sel]'); if (x && wiz) { wiz[x.dataset.sel] = x.value; renderWiz(); } });
listen('engine-progress', e => { engineMsg = e.payload.msg; enginePct = e.payload.pct; if (wiz && wiz.installing && !$('wiz').hidden) renderWiz(); renderPrefs(); });
listen('engine-done', async e => {
  if (wiz) wiz.installing = false;
  if (e.payload.ok) { toast('Search by meaning is ready. Orbis is now reading your documents in the background.'); if (!$('wiz').hidden) $('wiz').hidden = true; }
  else toast('The search engine could not be installed: ' + e.payload.error);
  await refreshStatus();
});

// ---------------------------------------------------------------- screen saver
// Windows starts it after the idle minutes chosen in settings (or the Preview button does). The globe
// keeps turning; a big clock sits top left. On the right: the index catching up, then, once everything
// is indexed, the PC's health. Any key, click or real mouse movement ends it.
let saverT0 = 0, saverPt = null, svTick = null, svKey = '', scannedNow = 0;
function setSaver(on) {
  if (on === saverOn) return;
  saverOn = on;
  document.body.classList.toggle('saver', on); $('saver').hidden = !on;
  renderDock();                                                // the other screen's half of the bar goes too
  clearInterval(svTick); svKey = '';
  if (on) {
    if (hasQuery() || sel) resetAll();
    $('pop').hidden = true;
    saverT0 = performance.now(); saverPt = null;
    let n = 0;
    svTick = setInterval(() => { tickClock(); renderSaver(); if (++n % 3 === 0) refreshStatus(); }, 1000);
    tickClock(); refreshStatus().then(renderSaver);
  } else { $('q').focus(); }
  if (drift.on) fitGlobe();
  if (on && voice.state !== 'off') voiceIdle(); else syncWake();
}
function endSaver() { if (!saverOn || performance.now() - saverT0 < (lockMode ? 700 : 1500)) return; invoke('exit_saver'); setSaver(false); }
// Lock with Orbis: the same view, and any touch (or switching away) hands over to Windows' lock screen
let lockMode = false;
listen('orbis-lock', e => { lockMode = !!e.payload; document.body.classList.toggle('olock', lockMode); });
addEventListener('blur', () => { if (saverOn && lockMode && performance.now() - saverT0 > 700) endSaver(); });
document.addEventListener('visibilitychange', () => { if (document.hidden && saverOn && lockMode) endSaver(); });
listen('saver', e => setSaver(!!e.payload));
// a part of the screen saver you can use (marked data-svkeep) takes its keys, clicks and wheel without
// ending it; saverHolds: parts that want the mouse free to reach them (moving it then ends nothing)
const saverHolds = [], svKeep = e => !!(e.target && e.target.closest && e.target.closest('[data-svkeep]'));
addEventListener('keydown', e => { if (saverOn && !svKeep(e)) { e.preventDefault(); e.stopPropagation(); endSaver(); } }, true);
addEventListener('pointerdown', e => { if (saverOn && !svKeep(e)) { e.preventDefault(); e.stopPropagation(); endSaver(); } }, true);
addEventListener('wheel', e => { if (saverOn && !svKeep(e)) endSaver(); }, { capture: true, passive: true });
addEventListener('pointermove', e => {
  if (!saverOn || performance.now() - saverT0 < 1500 || saverHolds.some(f => f())) return;
  if (!saverPt) { saverPt = [e.screenX, e.screenY]; return; }
  if (Math.hypot(e.screenX - saverPt[0], e.screenY - saverPt[1]) > 12) endSaver();   // not the odd twitch
}, true);
const RING = 251.3;
const gauge = (k, label, big) => `<div class="gg${big ? ' big' : ''}" data-g="${esc(k)}"><div class="ring"><svg viewBox="0 0 100 100" aria-hidden="true"><circle class="tk" cx="50" cy="50" r="48"/><circle class="trk" cx="50" cy="50" r="40"/><circle class="val" cx="50" cy="50" r="40" transform="rotate(-90 50 50)"/></svg><b></b></div><span class="gl">${esc(label)}</span><small></small></div>`;
function setGauge(k, p, val, subText, warn) {
  const el = $('svBody').querySelector(`[data-g="${CSS.escape(k)}"]`); if (!el) return;
  el.querySelector('.val').style.strokeDasharray = `${(clamp01(p) * RING).toFixed(1)} ${RING}`;
  el.querySelector('b').textContent = val; el.querySelector('small').textContent = subText; el.classList.toggle('warn', !!warn);
}
const stage = (k, label) => `<div class="stg" data-s="${k}"><div class="stg-h"><span>${label}</span><b></b></div><div class="pbar"><i></i></div><small></small></div>`;
function setStage(k, p, right, subText) {
  const el = $('svBody').querySelector(`[data-s="${k}"]`); if (!el) return;
  el.classList.toggle('ok', p === 1); el.querySelector('.pbar').classList.toggle('ind', p == null);
  if (p != null) el.querySelector('.pbar i').style.width = (clamp01(p) * 100).toFixed(1) + '%';
  el.querySelector('b').textContent = right; el.querySelector('small').textContent = subText;
}
const upFor = s => { const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60); return d ? `${d} D ${h} H` : h ? `${h} H ${m} MIN` : `${m} MIN`; };
function renderSaver() {
  if (!saverOn || !st) return;
  const e = st.sem || {}, docsOn = setting('semantic', false) && e.available;
  const checking = performance.now() - saverT0 < 4000, busy = checking || st.building || (docsOn && e.live) || !st.ready;
  const S = stats, phase = busy ? (checking ? 'check' : 'index') : 'health';
  const key = phase + '|' + (S ? S.drives.map(d => d.name).join(',') + (S.battery != null ? '|b' : '') : '') + '|' + docsOn;
  if (key !== svKey) {
    svKey = key;
    $('svPh').innerHTML = phase === 'health' ? '<b>SYSTEM HEALTH</b><span>Every file is indexed. Here is how the PC is doing.</span>'
      : `<b>${phase === 'check' ? 'CHECKING THE INDEX' : 'UPDATING THE INDEX'}</b><span>While you're away, Orbis catches up on your files. System health follows when it's done.</span>`;
    $('svBody').innerHTML = phase !== 'health' ? stage('drives', 'DRIVES') + (docsOn ? stage('docs', 'DOCUMENTS') : '')
      : `<div class="sv-big">${gauge('cpu', 'PROCESSOR', true)}${gauge('mem', 'MEMORY', true)}</div>
         <div class="sv-spark"><svg viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden="true"><polygon/><polyline/></svg><span>PROCESSOR · LAST 3 MINUTES</span></div>
         <div class="sv-lbl">DRIVES${S && S.battery != null ? ' & POWER' : ''}</div>
         <div class="sv-small">${S ? S.drives.map(d => gauge('d' + d.name, d.name)).join('') + (S.battery != null ? gauge('pwr', 'BATTERY') : '') : ''}</div>
         <div class="sv-meta" id="svMeta"></div>`;
  }
  if (phase !== 'health') {
    const scanned = scannedNow || st.scanned || 0, total = scanTotal();
    if (!st.ready || st.building) setStage('drives', total ? Math.min(.99, scanned / total) : null, total ? `${Math.min(99, Math.round(scanned / total * 100))}%` : num(scanned), `${num(scanned)} items scanned so far`);
    else setStage('drives', 1, num(st.items), `up to date · scanned ${ago(st.built_at).toLowerCase()}`);
    if (docsOn) {
      if (e.live) setStage('docs', e.of ? e.done / e.of : null, e.of ? `${Math.round(e.done / e.of * 100)}%` : '', `reading ${num(e.done)} of ${num(e.of)}`);
      else setStage('docs', 1, num(e.files), 'up to date');
    }
    return;
  }
  if (!S) return;
  const mem = S.mem_used / S.mem_total;
  setGauge('cpu', S.cpu / 100, Math.round(S.cpu) + '%', `${profile ? profile.cores + ' threads' : ''}`, S.cpu > 90);
  setGauge('mem', mem, Math.round(mem * 100) + '%', `${fmt(S.mem_used)} of ${fmt(S.mem_total)}`, mem > .9);
  for (const d of S.drives) { const u = 1 - d.free / d.total; setGauge('d' + d.name, u, Math.round(u * 100) + '%', fmt(d.free) + ' free', u > .9); }
  if (S.battery != null) setGauge('pwr', S.battery / 100, S.battery + '%', S.charging ? 'plugged in' : 'on battery', S.battery < 20 && !S.charging);
  const pts = cpuHist.length > 1 ? cpuHist.map((v, i) => `${(i / (cpuHist.length - 1) * 100).toFixed(1)},${(40 - v / 100 * 38).toFixed(1)}`).join(' ') : '';
  const sp = $('svBody').querySelector('.sv-spark svg');
  if (sp && pts) { sp.querySelector('polyline').setAttribute('points', pts); sp.querySelector('polygon').setAttribute('points', `0,40 ${pts} 100,40`); }
  const docs = docsOn ? e.files : 0;
  $('svMeta').textContent = `UP ${upFor(S.uptime)} · ${num(st.items)} ITEMS${docs ? ` · ${num(docs)} DOCUMENTS` : ''} · INDEXED ${ago(st.built_at)}`;
}

// ---------------------------------------------------------------- drives that come and go
// A USB drive or SD card plugged in for the first time asks whether it belongs on the map and in the
// search. Yes is remembered for that disk whatever letter it gets, and it comes back on its own next
// time; Never stops the asking; Not now asks again the next time Orbis starts.
document.body.insertAdjacentHTML('beforeend', '<div class="dvcard" id="dvcard" role="dialog" aria-label="New drive" hidden></div>');
let dvQueue = [], dvShown = null;
const dvSkip = new Set();
function dvNext() {
  const el = $('dvcard');
  dvQueue = dvQueue.filter(p => !dvSkip.has(p.volume));
  dvShown = saverOn ? null : dvQueue[0] || null;
  el.hidden = !dvShown;
  if (!dvShown) return;
  const p = dvShown, more = dvQueue.length - 1;
  el.innerHTML = `<div class="dvh"><b>NEW DRIVE</b><span>${esc(p.bus)}${more > 0 ? ` · ${more} more` : ''}</span></div>
    <div class="dvn"><b>${esc(p.name)}</b><span dir="auto">${esc(p.label || p.model || 'Untitled')}</span></div>
    <div class="dvs">${fmt(p.total)} · ${fmt(p.free)} free${p.label && p.model ? ' · ' + esc(p.model) : ''}</div>
    <div class="dvq">Add it to the map and the search? Orbis only reads the names of its files.</div>
    <div class="dvb"><button type="button" data-dv="add">ADD TO ORBIS</button><button type="button" data-dv="later">NOT NOW</button><button type="button" data-dv="never">NEVER</button></div>`;
}
function dvAdd(p) { if (!dvQueue.some(x => x.volume === p.volume)) dvQueue.push(p); dvNext(); }
$('dvcard').addEventListener('click', async e => {
  const b = e.target.closest('[data-dv]'); if (!b || !dvShown) return;
  const p = dvShown, k = b.dataset.dv, who = `${p.name} ${p.label}`.trim();
  dvQueue = dvQueue.filter(x => x.volume !== p.volume);
  if (k === 'later') dvSkip.add(p.volume);
  else {
    try { await invoke('drive_choose', { volume: p.volume, add: k === 'add' }); toast(k === 'add' ? `Adding ${who} to the map…` : `Orbis won't ask about ${who} again · undo it in What Orbis searches`); }
    catch (err) { toast(String(err)); }
  }
  dvNext();
});
listen('drive-arrived', e => dvAdd(e.payload));
listen('drive-back', e => toast(`${e.payload.name} ${e.payload.label} is back · it goes on the map`.replace('  ', ' ')));
listen('drive-left', e => {
  const { drive: p, mapped } = e.payload;
  dvQueue = dvQueue.filter(x => x.volume !== p.volume); dvNext();
  if (mapped) toast(`${p.name} ${p.label} was taken out · it leaves the map`.replace('  ', ' '));
});
listen('saver', () => setTimeout(dvNext, 50));
invoke('drive_pending').then(list => list.forEach(dvAdd)).catch(() => {});
// Taking a drive out. Orbis lets go of a drive by itself whenever Windows asks (Safely Remove, Explorer);
// EJECT does the asking. When something else still holds the drive the card says what, and FORCE IT takes the
// disk offline until it is unplugged (Windows asks for an administrator first).
const loadEjectable = () => invoke('drive_ejectable').then(l => { ejectable = new Set(l.map(x => x.toUpperCase())); if (selHit) renderDetail(); if (scope) renderScope(); }).catch(() => {});
loadEjectable();
listen('drives-changed', loadEjectable);
document.body.insertAdjacentHTML('beforeend', '<div class="dvcard" id="ejcard" role="alertdialog" aria-label="Eject" hidden></div>');
let ejBusy = false;
async function ejectDrive(d, force = false) {
  if (ejBusy) return;
  ejBusy = true; $('ejcard').hidden = true;
  toast(force ? `Taking ${d} offline…` : `Ejecting ${d}…`);
  try { await invoke('drive_eject', { drive: d, force }); toast(`${d} can be unplugged now`); }
  catch (err) {
    const el = $('ejcard');
    el.innerHTML = `<div class="dvh"><b>EJECT</b><span>${esc(d)}</span></div>
      <div class="dvq">${esc(String(err))}.</div>
      <div class="dvs">Force it: Windows asks for an administrator, then the drive goes offline until you unplug it. Anything still writing to it stops.</div>
      <div class="dvb"><button type="button" data-ejk="force">FORCE IT</button><button type="button" data-ejk="again">TRY AGAIN</button><button type="button" data-ejk="close">CLOSE</button></div>`;
    el.dataset.drive = d; el.hidden = false;
  }
  ejBusy = false; loadEjectable();
}
$('ejcard').addEventListener('click', e => {
  const b = e.target.closest('[data-ejk]'); if (!b) return;
  const el = $('ejcard'), d = el.dataset.drive; el.hidden = true;
  if (b.dataset.ejk !== 'close') ejectDrive(d, b.dataset.ejk === 'force');
});
// ---------------------------------------------------------------- timers and alarms
// Typed or said: "set an alarm for 10 minutes", "timer 25m", "remind me in an hour to call Ali", "alarm at 7:30",
// "wake me at 6 am tomorrow". Rust keeps them (they ring with Orbis in the tray, and survive a restart) and
// rings: Windows' alarm sound, a notification with Stop / Snooze, and the card here. The clock opens the list.
// A length of time ("10 minutes", "1h30m", "half an hour") in ms, or null when the words are not only that.
function durMs(s) {
  const W = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, forty: 40, 'forty-five': 45, fifty: 50, sixty: 60, ninety: 90 };
  s = s.toLowerCase().replace(/half an? hour/g, '30 minutes').replace(/(\d+) and a half (hours?|minutes?)/g, '$1.5 $2').replace(/\band\b|,/g, ' ');
  const re = /(\d+(?:\.\d+)?|[a-z-]+)\s*(hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/g;
  let ms = 0, n = 0, rest = s, m;
  while ((m = re.exec(s))) {
    const v = /^\d/.test(m[1]) ? parseFloat(m[1]) : W[m[1]];
    if (v == null) return null;
    ms += v * ({ h: 3600e3, m: 60e3, s: 1e3 }[m[2][0]]); n++; rest = rest.replace(m[0], ' ');
  }
  return n && !rest.trim() && ms >= 1000 ? Math.round(ms) : null;
}
// A time of day ("7:30", "6 am", "18:00 tomorrow", "9 tonight") as the next time it comes, in ms, or null
function atMs(s) {
  const m = /^(\d{1,2})(?:[:.](\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?\s*(today|tonight|tomorrow)?$/i.exec(s.trim());
  if (!m) return null;
  const h = +m[1], mi = m[2] ? +m[2] : 0, ap = m[3] ? m[3][0].toLowerCase() : '', day = (m[4] || '').toLowerCase();
  if (h > 23 || mi > 59 || (ap && (h < 1 || h > 12))) return null;
  // "7" could be morning or evening: whichever comes first ("tonight" means the evening)
  const hours = ap ? [h % 12 + (ap === 'p' ? 12 : 0)] : h > 12 || h === 0 ? [h] : day === 'tonight' ? [h % 12 + 12] : [h % 12, h % 12 + 12];
  const now = Date.now();
  const at = hours.map(hh => {
    const d = new Date(); d.setHours(hh, mi, 0, 0);
    if (day === 'tomorrow') d.setDate(d.getDate() + 1); else if (d.getTime() <= now) d.setDate(d.getDate() + 1);
    return d.getTime();
  });
  return Math.min(...at);
}
// The whole phrase -> { kind, due, label } or null (anything else is a search)
function parseAlarm(raw) {
  const orig = raw.trim().replace(/[.!?؟]+$/, '').replace(/^(orbis,?\s+)?(please\s+)?/i, ''), s = orig.toLowerCase();
  let m = /^(?:set|start|make|create)?\s*(?:an?\s+|the\s+|me\s+an?\s+)?(alarm|timer|reminder|countdown)\s+(?:(for|in|at|after)\s+)?(.+)$/.exec(s)
    || /^(remind me|wake me(?: up)?|ping me|alert me)\s+(in|at|after)\s+(.+)$/.exec(s);
  let word, prep, rest;
  if (m) [, word, prep, rest] = m;
  else if ((m = /^(.+?)\s+(timer|alarm)$/.exec(s))) { rest = m[1]; word = m[2]; prep = ''; }   // "25 minute timer"
  else return null;
  prep = prep || '';
  // the label comes after the time: "... 10 minutes to call Ali", "... at 7 called gym"
  const tries = [[rest, '']];
  for (const sep of rest.matchAll(/\s+(?:to|for|called|named|labell?ed|saying|about)\s+/g)) tries.unshift([rest.slice(0, sep.index), orig.slice(orig.length - (rest.length - sep.index - sep[0].length))]);
  for (const [head, label] of tries.reverse()) {
    const h = head.replace(/(\d)\s*(minute|hour|second)\b/, '$1 $2s').trim();   // "25 minute" timer
    const atFirst = prep === 'at' || /:|\d\s*(a\.?m|p\.?m)|tonight|tomorrow/.test(h);
    const d = atFirst ? null : durMs(h), t = d == null ? atMs(h) : null;
    if (d != null && prep !== 'at') return { kind: 'timer', due: Date.now() + d, len: d, label: label.replace(/[.!?]+$/, '') };
    if (t != null && !/^(in|after)$/.test(prep)) return { kind: 'alarm', due: t, label: label.replace(/[.!?]+$/, '') };
  }
  return null;
}
function fmtDur(ms) {
  const t = Math.round(ms / 1000), h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = t % 60;
  return [h ? h + ' h' : '', m ? m + ' min' : '', s && !h ? s + ' s' : ''].filter(Boolean).join(' ') || '0 s';
}
function fmtWhen(due) {
  const d = new Date(due), today = new Date(), tom = new Date(); tom.setDate(tom.getDate() + 1);
  const same = (a, b) => a.toDateString() === b.toDateString();
  return `${hm(d)} ${ampm(d)}${same(d, today) ? '' : same(d, tom) ? ' tomorrow' : ' ' + d.toLocaleDateString('en-GB', { weekday: 'long' })}`;
}
const alarmText = a => (a.kind === 'alarm' ? `Alarm at ${fmtWhen(a.due)}` : `Timer for ${fmtDur(a.len)} · rings at ${fmtWhen(a.due)}`) + (a.label ? ` · ${a.label}` : '');
async function setAlarm(a) {
  const due = a.kind === 'timer' ? Date.now() + a.len : a.due;   // a timer starts when it is set, not when it was typed
  try { await invoke('timer_add', { kind: a.kind, label: a.label || '', due }); toast(alarmText({ ...a, due }).replace(/^Timer for/, 'Timer set:').replace(/^Alarm at/, 'Alarm set for')); return true; }
  catch (e) { toast(String(e)); return false; }
}
let timers = [];
const tmLeft = x => Math.max(0, x.due - Date.now());
const tmClock = ms => { const t = Math.ceil(ms / 1000), h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = t % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0'); };
document.body.insertAdjacentHTML('beforeend', `<section class="tmpanel" id="tmpanel" hidden aria-label="Timers and alarms"></section>
  <div class="tmring" id="tmring" role="alertdialog" aria-label="Alarm" hidden></div>`);
document.querySelector('.status').insertAdjacentHTML('afterbegin','<button type="button" class="tmchip" id="tmchip" title="Timers and alarms" hidden></button>');
function renderTimerChip() {
  const el = $('tmchip'), next = timers.filter(x => !x.ringing).sort((a, b) => a.due - b.due)[0], ring = timers.some(x => x.ringing);
  el.hidden = !next && !ring;
  tbTimersMark();
  if (el.hidden) return;
  el.classList.toggle('ringing', ring);
  el.innerHTML = ring ? '⏰ RINGING' : `${next.kind === 'alarm' ? '⏰' : '⏱'} ${next.kind === 'alarm' && tmLeft(next) > 3600e3 ? hm(new Date(next.due)) + ' ' + ampm(new Date(next.due)) : tmClock(tmLeft(next))}${timers.length > 1 ? ` <small>+${timers.length - 1}</small>` : ''}`;
}
function renderTimers() {
  renderTimerChip();
  const p = $('tmpanel');
  if (!p.hidden) {
    const list = [...timers].sort((a, b) => a.due - b.due);
    const rowOf = x => {
      const len = x.due - x.set_at, left = tmLeft(x), pc = x.kind === 'timer' && len > 0 ? (1 - left / len) * 100 : 0;
      return `<div class="tmitem${x.ringing ? ' ringing' : ''}" data-tm="${x.id}">
        <span class="tmk">${x.kind === 'alarm' ? '⏰' : '⏱'}</span>
        <span class="tmn"><b>${x.ringing ? 'RINGING' : x.kind === 'alarm' ? fmtWhen(x.due) : tmClock(left)}</b><small dir="auto">${esc(x.label || (x.kind === 'alarm' ? 'Alarm' : fmtDur(len) + ' timer'))}${x.kind === 'timer' && !x.ringing ? ' · rings at ' + fmtWhen(x.due) : x.kind === 'alarm' && !x.ringing ? ' · in ' + fmtDur(Math.ceil(left / 60e3) * 60e3) : ''}</small></span>
        ${x.ringing ? '<button type="button" data-tmsnz>SNOOZE 5</button><button type="button" class="pri" data-tmstop>STOP</button>' : '<button type="button" class="tmx" data-tmstop aria-label="Cancel">×</button>'}
        ${x.kind === 'timer' && !x.ringing ? `<i class="tmbar" style="width:${pc.toFixed(1)}%"></i>` : ''}</div>`;
    };
    p.innerHTML = `<div class="tmh"><b>TIMERS &amp; ALARMS</b><button type="button" class="tmx" data-tmclose aria-label="Close">×</button></div>
      <div class="tmlist">${list.length ? list.map(rowOf).join('') : '<div class="tmempty">Nothing set. Type or say “alarm for 10 minutes” or “alarm at 7:30”.</div>'}</div>
      <div class="tmquick">${[[1, '1 MIN'], [5, '5'], [10, '10'], [15, '15'], [25, '25'], [60, '1 H']].map(([m, l]) => `<button type="button" data-tmq="${m}">${l}</button>`).join('')}</div>
      <form class="tmadd" id="tmadd"><input id="tmin" placeholder="10m · 1h30 · 7:30 am · 6 pm tomorrow" autocomplete="off" spellcheck="false"><input id="tmlabel" placeholder="Label (optional)" autocomplete="off" dir="auto"><button type="submit">SET</button></form>`;
  }
  const r = $('tmring'), ringing = timers.filter(x => x.ringing);
  r.hidden = !ringing.length || saverOn;
  if (!r.hidden) {
    const x = ringing[0];
    r.innerHTML = `<div class="tmrh">${x.kind === 'alarm' ? 'ALARM' : 'TIME’S UP'}${ringing.length > 1 ? ` · ${ringing.length - 1} more` : ''}</div>
      <div class="tmrt">${x.kind === 'alarm' ? fmtWhen(x.due).replace(/ tomorrow| \w+day$/, '') : fmtDur(x.due - x.set_at)}</div>
      ${x.label ? `<div class="tmrl" dir="auto">${esc(x.label)}</div>` : ''}
      <div class="tmrb"><button type="button" data-tmsnz="${x.id}">SNOOZE 5 MIN</button><button type="button" class="pri" data-tmstop="${x.id}">STOP</button></div>`;
  }
}
// typing in the panel's boxes must not be rebuilt under the cursor: only the countdowns change each second
function tickTimers() {
  renderTimerChip();
  const p = $('tmpanel');
  if (p.hidden || !timers.length) return;
  if (p.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') {
    p.querySelectorAll('[data-tm]').forEach(el => { const x = timers.find(t => t.id === +el.dataset.tm); if (x && x.kind === 'timer' && !x.ringing) el.querySelector('b').textContent = tmClock(tmLeft(x)); });
    return;
  }
  renderTimers();
}
setInterval(tickTimers, 1000);
async function loadTimers() { try { timers = await invoke('timers_list'); } catch { return; } renderTimers(); }
loadTimers();
listen('timers', e => { timers = e.payload || []; renderTimers(); });
listen('timer-ring', () => loadTimers());
function openTimers(on = $('tmpanel').hidden) { $('tmpanel').hidden = !on; renderTimers(); if (on) setTimeout(() => $('tmin') && $('tmin').focus(), 0); }
$('tmchip').onclick = () => openTimers();
$('clock').closest('.clock').addEventListener('click', () => openTimers());
$('clock').closest('.clock').title = 'Timers and alarms';
async function timerAnswer(e) {
  const b = e.target.closest('[data-tmstop],[data-tmsnz],[data-tmq],[data-tmclose]'); if (!b) return;
  const id = +(b.dataset.tmstop || b.dataset.tmsnz || (b.closest('[data-tm]') || {}).dataset?.tm);
  if (b.dataset.tmclose != null) { openTimers(false); return; }
  if (b.dataset.tmq) { await setAlarm({ kind: 'timer', len: +b.dataset.tmq * 60e3, label: ($('tmlabel') || {}).value || '' }); return; }
  try { if (b.dataset.tmsnz != null) { await invoke('timer_snooze', { id, minutes: 5 }); toast('Snoozed for 5 minutes'); } else await invoke('timer_cancel', { id }); }
  catch (err) { toast(String(err)); }
}
$('tmpanel').addEventListener('click', timerAnswer);
$('tmring').addEventListener('click', timerAnswer);
$('tmpanel').addEventListener('submit', async e => {
  e.preventDefault();
  const v = $('tmin').value.trim(), label = $('tmlabel').value.trim(); if (!v) return;
  const d = durMs(v.replace(/^(\d+(?:\.\d+)?)$/, '$1 minutes').replace(/^(\d+)h(\d+)$/i, '$1h $2m')), t = d == null ? atMs(v) : null;
  if (d == null && t == null) { toast('Try 10m, 1h30, 90 seconds, 7:30 am or 6 pm tomorrow'); return; }
  if (await setAlarm(d != null ? { kind: 'timer', len: d, label } : { kind: 'alarm', due: t, label })) { $('tmin').value = ''; $('tmlabel').value = ''; }
});
addEventListener('keydown', e => {
  if (e.key === 'Escape' && !$('tmpanel').hidden) { openTimers(false); e.stopPropagation(); }
  if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 't') { e.preventDefault(); openTimers(); }
}, true);
// ---------------------------------------------------------------- live activity
// What is being done to files right now, on every data drive (on the map or not). While something runs, a
// slim bar at the bottom says what and how fast: the busiest operation, its files a second, each drive's
// write speed (from its free space: a copy shows even when Orbis cannot tell where its files come from -
// Windows does not say). A click opens the details: every operation running, its folders, files, size and
// the last minute as a small graph. Nothing shows while nothing happens. Windows never says how many files
// a copy will have, so the bar shows work flowing, not a percentage.
document.body.insertAdjacentHTML('beforeend', `<section class="lva" id="lva" aria-label="File activity" hidden>
  <div class="lvx" id="lvx" hidden></div>
  <button type="button" class="lvm" id="lvm" aria-expanded="false"><span id="lvmt"></span><i class="lvbar"><i></i></i></button></section>`);
const liveOps = new Map(), LV_ACTIVE = 6, LV_KEEP = 60;   // running: a file in the last 6 s
let liveIo = [], liveIoAvg = new Map(), lvOpen = false;
const LV_NAMES = { copy: 'COPY', move: 'MOVE', delete: 'DELETE', new: 'NEW FILES' };
// a copy is what you're watching for; new files are mostly programs saving their own work
const LV_RANK = { copy: 3, move: 3, delete: 2, new: 1 }, LV_BUSY = 4 * 1024 * 1024;
function lvBump(o, now, n) {
  const s = Math.floor(now);
  if (o.sec == null) o.sec = s;
  while (o.sec < s) { o.sec++; o.hist[o.sec % 60] = 0; }
  o.hist[s % 60] += n;
}
const lvRate = (o, now) => [1, 2, 3, 4, 5].reduce((s, k) => s + o.hist[(Math.floor(now) - k + 60) % 60], 0) / 5;
const lvFmtRate = r => r < 10 ? r.toFixed(1) : String(Math.round(r));
// one job, one row: a copy mirrors its folders, so the folders both ends share at the end are dropped -
// E:\Users\Sam\Music -> F:\Backup\Old PC\Sam\Music is the job E:\Users -> F:\Backup\Old PC;
// a delete or new files go with their top folder (D:\Projects\...)
function lvJob(f) {
  if (f.from && f.to) {
    const a = f.from.split('\\'), b = f.to.split('\\');
    let k = 0;
    while (k < a.length - 1 && k < b.length - 1 && a[a.length - 1 - k].toLowerCase() === b[b.length - 1 - k].toLowerCase()) k++;
    return [a.slice(0, a.length - k).join('\\'), b.slice(0, b.length - k).join('\\')];
  }
  const top = p => p.split('\\').slice(0, 3).join('\\');
  return [f.from ? top(f.from) : '', f.to ? top(f.to) : ''];
}
listen('fs-flow', e => {
  const now = Date.now() / 1000;
  for (const f of e.payload) {
    const [from, to] = lvJob(f), key = f.op + '|' + from + '|' + to;
    let o = liveOps.get(key);
    if (!o) { o = { op: f.op, from, to, n: 0, bytes: 0, hist: new Array(60).fill(0), first: now }; liveOps.set(key, o); }
    o.n += f.n; o.bytes += f.bytes || 0; o.last = now; o.at = f.to || f.from; lvBump(o, now, f.n);
  }
  renderLive();
});
// each drive's speeds, averaged over 3 s
listen('fs-io', e => {
  liveIo = e.payload || [];
  for (const d of liveIo) { const a = liveIoAvg.get(d.drive) || []; a.push(d); if (a.length > 3) a.shift(); liveIoAvg.set(d.drive, a); }
  // a big file says nothing while it is written: while its drive is being written, the latest job into it goes on
  const now = Date.now() / 1000;
  for (const d of liveIo.filter(x => x.rate > 1024 * 1024)) {
    const o = [...liveOps.values()].filter(x => (x.to || '').slice(0, 2).toUpperCase() === d.drive.toUpperCase() && x.op !== 'delete' && now - x.last < 120).sort((p, q) => q.last - p.last)[0];
    if (o) o.last = now;
  }
  renderLive();
});
// the drives busy now: written or freed fast, and while anything is written, the ones it is read from
const ioBusy = () => {
  const avg = liveIo.map(d => { const a = liveIoAvg.get(d.drive) || [d], m = k => a.reduce((s, x) => s + (x[k] || 0), 0) / a.length; return { ...d, rate: m('rate'), read: m('read'), freed: m('freed') }; });
  const writing = avg.some(d => d.rate > LV_BUSY);
  return avg.filter(d => d.rate > LV_BUSY || d.freed > LV_BUSY || (writing && d.read > LV_BUSY));
};
const ioText = d => [d.rate > LV_BUSY && `${d.drive} writing ${fmt(d.rate)}/s`, d.read > LV_BUSY && `${d.drive} reading ${fmt(d.read)}/s`, d.freed > LV_BUSY && `${d.drive} freeing ${fmt(d.freed)}/s`].filter(Boolean).join(' · ');
// no file news, but one drive read while another is written as fast: a transfer between them (D: → F:)
function ioPair(io) {
  const w = io.filter(d => d.rate > LV_BUSY).sort((a, b) => b.rate - a.rate)[0];
  const r = w && io.filter(d => d.drive !== w.drive && d.read > LV_BUSY).sort((a, b) => b.read - a.read)[0];
  return r ? `<b class="op-copy">TRANSFER</b><span>${esc(r.drive)} → ${esc(w.drive)}</span>` : '<b class="op-new">WRITING</b>';
}
// "F:\Backup\From Old Laptop\Downloads" -> "F:\…\From Old Laptop\Downloads"
const lvShort = p => { const parts = (p || '').split('\\').filter(Boolean); return parts.length <= 3 ? p : `${parts[0]}\\…\\${parts.slice(-2).join('\\')}`; };
function renderLive() {
  const now = Date.now() / 1000;
  for (const [k, o] of liveOps) if (now - o.last > LV_KEEP) liveOps.delete(k);
  const io = ioBusy(), into = dr => io.some(d => d.rate > LV_BUSY && d.drive.toUpperCase() === (dr || '').slice(0, 2).toUpperCase());
  // a few new files (a program saving its work) aren't worth the bar; many, or into a drive being filled, are
  const running = [...liveOps.values()].filter(o => now - o.last < LV_ACTIVE && (o.op !== 'new' || o.n >= 20 || into(o.to)))
    .sort((a, b) => LV_RANK[b.op] - LV_RANK[a.op] || lvRate(b, now) - lvRate(a, now) || b.last - a.last);
  const on = running.length > 0 || io.length > 0;
  $('lva').hidden = !on || saverOn;
  if (!on) { lvOpen = false; $('lvx').hidden = true; $('lvm').setAttribute('aria-expanded', 'false'); return; }
  // the bar: the busiest operation in one line
  const top = running[0], r = top ? lvRate(top, now) : 0;
  const what = top ? `<b class="op-${top.op}">${LV_NAMES[top.op] || top.op.toUpperCase()}</b><span dir="auto">${top.to ? '→ ' + esc(lvShort(top.to)) : esc(lvShort(top.from))}</span>`
    : ioPair(io);
  $('lvmt').innerHTML = `${what}<small>${top ? `${r ? lvFmtRate(r) + ' files/s · ' : ''}${num(top.n)} file${top.n === 1 ? '' : 's'}` : ''}${io.length ? (top ? ' · ' : '') + io.map(ioText).join(' · ') : ''}${running.length > 1 ? ` · +${running.length - 1} more` : ''}</small>`;
  $('lvm').className = 'lvm op-' + (top ? top.op : 'new');
  if (!lvOpen) return;
  // the details: every operation running
  $('lvx').innerHTML = `<div class="lvh"><b>RUNNING NOW</b><span>${io.map(d => `<i class="${d.rate > LV_BUSY || d.read > LV_BUSY ? 'w' : 'f'}">${esc(ioText(d))}</i>`).join('')}</span></div>`
    + (running.length ? running.slice(0, 6).map((o, i) => {
      const rr = lvRate(o, now);
      const where = o.from && o.to ? `<span title="${esc(o.from)}">${esc(lvShort(o.from))}</span><em>→</em><span title="${esc(o.to)}">${esc(lvShort(o.to))}</span>`
        : `<span title="${esc(o.from || o.to)}">${esc(lvShort(o.from || o.to))}</span>`;
      return `<div class="lvr op-${o.op}"><div class="lvt"><b>${LV_NAMES[o.op] || o.op.toUpperCase()}</b><small>${num(o.n)} file${o.n === 1 ? '' : 's'}${o.bytes ? ' · ' + fmt(o.bytes) : ''}${rr ? ' · ' + lvFmtRate(rr) + '/s' : ''}</small></div>
        <div class="lvw" dir="auto">${where}</div>${o.at && o.at !== (o.to || o.from) ? `<div class="lvn" dir="auto" title="${esc(o.at)}">now in ${esc(lvShort(o.at))}</div>` : ''}<canvas class="lvg" data-i="${i}" width="300" height="24"></canvas></div>`;
    }).join('') : '<div class="lvidle">Files are being written; Orbis cannot tell from where.</div>');
  running.slice(0, 6).forEach((o, i) => {
    const cv = $('lvx').querySelector(`canvas[data-i="${i}"]`); if (!cv) return;
    lvBump(o, now, 0);
    const c = cv.getContext('2d'), s = Math.floor(now), max = Math.max(1, ...o.hist), col = getComputedStyle($('lva')).getPropertyValue(`--c-${o.op}`).trim() || theme.acc;
    c.clearRect(0, 0, 300, 24); c.fillStyle = col;
    for (let k = 0; k < 60; k++) { const v = o.hist[(s - 59 + k + 60) % 60]; if (!v) continue; const h = Math.max(2, 22 * v / max); c.globalAlpha = .35 + .65 * (k / 59); c.fillRect(k * 5, 24 - h, 4, h); }
  });
}
$('lvm').onclick = () => { lvOpen = !lvOpen; $('lvx').hidden = !lvOpen; $('lvm').setAttribute('aria-expanded', String(lvOpen)); renderLive(); };
setInterval(() => { if (!document.hidden) renderLive(); }, 1000);
listen('saver', () => setTimeout(renderLive, 50));
// ---------------------------------------------------------------- startup
async function loadBase() {
  const list = await invoke('base_graph');
  const q = $('q').value.trim(), first = !G.size;
  G.clear(); nameHits = []; semHits = []; sel = null; selHit = null; selInfo = null;
  list.forEach(n => addNode(n, true));
  ROOT = [...G.values()].find(n => n.kind === K.ROOT) || null;
  buildWeb(); computeHeat(); glBuild(); buildPathIndex(); pickLandmarks();
  $('overlay').hidden = true; $('q').disabled = false;
  await refreshStatus(); tickStats();
  if (q) runSearch(q); else { renderAll(); if (first && !reduce) { startDrift(); cam.fold = 1; } else if (drift.on) fitGlobe(); else fitAll(); if (view.to && first) Object.assign(view, view.to, { to: null }); }
  if (first) { introT0 = reduce ? -99 : T; setTimeout(() => document.body.classList.remove('boot'), reduce ? 0 : 900); }
  loadDock();
  $('q').focus();
}
listen('index-progress', e => { scannedNow = e.payload; $('ovS').textContent = `${num(e.payload)} items scanned`; });
// a scan walks more entries than the map keeps, so progress is measured against the last full scan
const scanTotal = () => { try { return +localStorage.getItem('orbis.scanTotal') || 0; } catch { return 0; } };
listen('index-reshaped', e => {
  const [was, now, secs] = e.payload, d = now - was;
  toast(`${d < 0 ? `Left out ${num(-d)} items` : `Added back ${num(d)} items`} · no re-scan · ${secs.toFixed(1)} s`);
});
listen('index-built', e => {
  try { if (scannedNow) localStorage.setItem('orbis.scanTotal', String(scannedNow)); } catch {}
  scannedNow = 0;
  if (!saverOn) toast(`Drives re-scanned in ${Math.round(e.payload)} s`);
});
listen('index-ready', () => loadBase());
setInterval(() => { if (G.size) computeHeat(); }, 600000);   // heat ages: re-rank every 10 minutes
(async () => {
  glInit(); resize(); applyTheme('ice', false); tickClock(); startLoop();
  const s = await refreshStatus();
  if (s) { applyTheme(s.theme, false); kiosk = s.kiosk; renderWin(); if (s.saver_active) setSaver(true); loadVoice(); loadTextInfo(); }
  // what this PC can run smoothly: limits for the settings, and anything saved beyond them is brought down
  invoke('system_profile').then(p => { profile = p; computeCaps(); renderPrefs(); clampToCaps(); }).catch(() => {});
  refreshNews(); loadWsCmds();
  if (s && s.settings && !s.settings.setup_done && !s.saver_active) setTimeout(() => { if (!saverOn) openSetup(true); }, 2200);   // after the map has assembled
  tickStats();
  if (s && s.ready) { loadBase(); return; }
  document.body.classList.remove('boot');
  $('overlay').hidden = false;
  // "index-ready" can fire before this page listens, so also ask once a second
  const poll = setInterval(async () => {
    const x = await invoke('status');
    if (x.ready) { clearInterval(poll); if (!$('overlay').hidden) loadBase(); }
    else $('ovS').textContent = `${num(x.scanned)} items scanned`;
  }, 1000);
})();
