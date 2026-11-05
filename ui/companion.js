// Orbis on a second screen (the "companion"): while the main screen shows the globe, this one shows
// the PC's health, today's activity, your apps (or, while the main screen points at a result, a large
// preview of it), and the news. During the screen saver (the main screen has the clock and the health)
// it shows your day and a music visualizer, so no screen is left showing the desktop. It reads the same
// data as the main view; nothing here changes anything.
const { invoke, convertFileSrc } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const num = n => Number(n).toLocaleString('en-US');
const fmt = b => b == null ? '—' : b >= 1e12 ? (b / 1e12).toFixed(2) + ' TB' : b >= 1e9 ? (b / 1e9).toFixed(b >= 1e11 ? 0 : 1) + ' GB'
  : b >= 1e6 ? (b / 1e6).toFixed(1) + ' MB' : b >= 1e3 ? Math.round(b / 1e3) + ' KB' : b + ' B';
const day = s => s ? new Date(s * 1000).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';
const K = { FILE: 0, DIR: 1, LINK: 2, DRIVE: 3, ROOT: 4, TOOL: 5 };
const extOf = (name, kind) => kind === K.FILE ? (name.includes('.') ? name.split('.').pop().toUpperCase().slice(0, 4) : 'FILE') : 'DIR';
const hm = d => `${d.getHours() % 12 || 12}:${String(d.getMinutes()).padStart(2, '0')}`, ampm = d => d.getHours() < 12 ? 'AM' : 'PM';

// what this screen shows: all (the only other screen), focus (preview + today), status (health + news),
// clock (a big clock and the health). The window keeps its role until screens come or go.
let role = new URLSearchParams(location.search).get('role') || 'all';
let counts = null, settings = {}, saverOn = false, saverT0 = 0, saverPt = null, cpuHist = [], focus = null, focusSeq = 0, recent = [];

function applyTheme(key) {
  const t = THEMES[key] || THEMES.ice, st = document.documentElement.style;
  for (const v of ['bg', 'bg2', 'grid', 'acc', 'lit', 'ink', 'dim', 'panel', 'line', 'heat']) st.setProperty('--' + v, t[v]);
  document.documentElement.classList.toggle('light', !!t.light);
  sky = t; themeKey = THEMES[key] ? key : 'ice'; paintSky();
  if (appList.length) ensureIcons(appList).then(() => { if (!focus) renderApps(); });
}
// one sky over every screen, each drawing its own part (sky_span); a window that does not fill its screen
// gets stars of its own, seeded by where it is
let sky = THEMES.ice, themeKey = 'ice', spanT = null;
async function paintSky() {
  let span = null; try { span = await invoke('sky_span'); } catch { /* an older build */ }
  drawSky($('bg'), sky, innerWidth, innerHeight, span ? 20261017 : 20261017 + Math.abs(screenX * 7 + screenY * 13) + 1, span);
}
addEventListener('resize', () => { clearTimeout(spanT); spanT = setTimeout(paintSky, 300); });
async function loadStatus() {
  try {
    const st = await invoke('status');
    settings = st.settings; applyTheme(st.settings.theme);
    counts = { items: st.items, apps: st.apps, docs: st.sem && st.settings.semantic ? st.sem.files : 0 };
    setSaver(!!st.saver_active);
  } catch { /* the main view is still starting */ }
  renderNewsCard();
}

// ---------------------------------------------------------------- clock and health
function tickClock() {
  const d = new Date();
  $('clock').innerHTML = `${hm(d)}<small>${ampm(d)}</small>`;
  $('date').textContent = d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).toUpperCase();
  if (saverOn || role === 'clock') { $('sclock').textContent = hm(d); $('sampm').textContent = ampm(d); $('sdate').textContent = $('date').textContent; }
}
const RING = 251.3;
const gauge = (k, label, big) => `<div class="gg${big ? ' big' : ''}" data-g="${esc(k)}"><div class="ring"><svg viewBox="0 0 100 100" aria-hidden="true"><circle class="tk" cx="50" cy="50" r="48"/><circle class="trk" cx="50" cy="50" r="40"/><circle class="val" cx="50" cy="50" r="40" transform="rotate(-90 50 50)"/></svg><b></b></div><span class="gl">${esc(label)}</span><small></small></div>`;
function setGauge(k, p, val, subText, warn) {
  const el = document.querySelector(`.health [data-g="${CSS.escape(k)}"]`); if (!el) return;
  el.querySelector('.val').style.strokeDasharray = `${(Math.max(0, Math.min(1, p)) * RING).toFixed(1)} ${RING}`;
  el.querySelector('b').textContent = val; el.querySelector('small').textContent = subText; el.classList.toggle('warn', !!warn);
}
let gaugeKey = '';
const upFor = s => { const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60); return d ? `${d} d ${h} h` : h ? `${h} h ${m} min` : `${m} min`; };
async function tickStats() {
  let s; try { s = await invoke('sys_stats'); } catch { return; }
  cpuHist.push(s.cpu); if (cpuHist.length > 60) cpuHist.shift();
  const mem = s.mem_used / s.mem_total;
  if (saverOn || role === 'clock') {
    $('shealth').innerHTML = `<span><b>${Math.round(s.cpu)}%</b>PROCESSOR</span><span><b>${Math.round(mem * 100)}%</b>MEMORY</span>`
      + s.drives.slice(0, 3).map(d => `<span><b>${fmt(d.free)}</b>${esc(d.name)} FREE</span>`).join('')
      + (s.battery != null ? `<span><b>${s.battery}%</b>${s.charging ? 'PLUGGED IN' : 'BATTERY'}</span>` : '');
    if (saverOn) return;
  }
  const key = s.drives.map(d => d.name).join(',') + (s.battery != null ? '|b' : '');
  if (key !== gaugeKey) {
    gaugeKey = key;
    $('gbig').innerHTML = gauge('cpu', 'PROCESSOR', true) + gauge('mem', 'MEMORY', true);
    $('glbl').textContent = s.battery != null ? 'DRIVES & POWER' : 'DRIVES';
    $('gsmall').innerHTML = s.drives.map(d => gauge('d' + d.name, d.name)).join('') + (s.battery != null ? gauge('pwr', 'BATTERY') : '');
  }
  setGauge('cpu', s.cpu / 100, Math.round(s.cpu) + '%', 'now', s.cpu > 90);
  setGauge('mem', mem, Math.round(mem * 100) + '%', `${fmt(s.mem_used)} of ${fmt(s.mem_total)}`, mem > .9);
  for (const d of s.drives) { const u = d.total ? 1 - d.free / d.total : 0; setGauge('d' + d.name, u, Math.round(u * 100) + '%', fmt(d.free) + ' free', u > .9); }
  if (s.battery != null) setGauge('pwr', s.battery / 100, s.battery + '%', s.charging ? 'plugged in' : 'on battery', s.battery < 20 && !s.charging);
  // the scale follows the load (0-25%, 0-50% or 0-100%), so a quiet PC still shows its detail
  const top = Math.max(...cpuHist), scale = top <= 20 ? 25 : top <= 42 ? 50 : 100;
  $('sparkLbl').textContent = `PROCESSOR · LAST 2 MINUTES · 0–${scale}%`;
  const pts = cpuHist.length > 1 ? cpuHist.map((v, i) => `${(i / (cpuHist.length - 1) * 100).toFixed(1)},${(40 - Math.min(v, scale) / scale * 38).toFixed(1)}`).join(' ') : '';
  const sp = document.querySelector('.health .sv-spark svg');
  if (pts) { sp.querySelector('polyline').setAttribute('points', pts); sp.querySelector('polygon').setAttribute('points', `0,40 ${pts} 100,40`); }
  $('facts').textContent = (counts ? `${num(counts.items)} ITEMS · ${counts.docs ? num(counts.docs) + ' DOCUMENTS · ' : ''}${num(counts.apps)} APPS · ` : '') + `UP ${upFor(s.uptime).toUpperCase()}`;
}

// ---------------------------------------------------------------- today
let todayBusy = false, todayInfo = null;
async function refreshToday() {
  if (todayBusy) return; todayBusy = true;
  try {
    const sod = new Date(); sod.setHours(0, 0, 0, 0);
    const r = await invoke('activity', { from: Math.floor(sod / 1000), to: Math.floor(Date.now() / 1000) + 60, tz: -sod.getTimezoneOffset() });
    const maxH = Math.max(1, ...r.hours), now = new Date().getHours();
    $('thours').innerHTML = r.hours.map((v, i) => `<i style="height:${v ? 8 + 92 * v / maxH : 2}%;opacity:${i > now ? .25 : 1}" title="${String(i).padStart(2, '0')}:00 · ${num(v)}"></i>`).join('');
    // the busiest folders, named by the place their newest file sits in
    const byFolder = new Map();
    for (const h of r.files) { const f = h.chain[h.chain.length - 2]; if (f) byFolder.set(f.name, (byFolder.get(f.name) || 0) + 1); }
    $('tsum').innerHTML = r.total ? `<b>${num(r.total)}</b> file${r.total === 1 ? '' : 's'} changed in <b>${num(r.folders.length)}</b> place${r.folders.length === 1 ? '' : 's'} so far today.` : 'A quiet day so far: no files changed.';
    const top = [...byFolder].sort((a, b) => b[1] - a[1]);
    $('tfold').innerHTML = top.slice(0, 8).map(([n, c]) => `<li><span dir="auto">${esc(n)}</span><em>${num(c)}</em></li>`).join('');
    todayInfo = { total: r.total, places: r.folders.length, top: top.slice(0, 3) };
    renderDay();
  } catch { /* the index is still loading */ }
  todayBusy = false;
}
// ---------------------------------------------------------------- apps
// Pinned apps first, then the most used, with their icons in the theme's colours (as on the main
// screen). + ADD APP pins any installed app; right-click a pinned one to take it off.
let appList = [], adding = null;
const iconRaw = new Map(), iconThemed = new Map();
const rgbArr = hex => { const v = parseInt(hex.slice(1), 16); return [v >> 16, v >> 8 & 255, v & 255]; };
const mixArr = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
function themeIcon(id) {
  const key = themeKey + '|' + id, src = iconRaw.get(id), theme = sky;
  if (iconThemed.has(key) || !src) return Promise.resolve();
  return new Promise(res => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas'); c.width = c.height = 96;
      const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(img, 0, 0, 96, 96);
      const d = x.getImageData(0, 0, 96, 96), p = d.data, acc = rgbArr(theme.acc);
      const dark = theme.light ? rgbArr(theme.lit) : mixArr(rgbArr(theme.bg), acc, .45), bright = theme.light ? mixArr(rgbArr(theme.bg), acc, .35) : rgbArr(theme.lit);
      for (let i = 0; i < p.length; i += 4) {
        if (!p[i + 3]) continue;
        const L = (p[i] * .299 + p[i + 1] * .587 + p[i + 2] * .114) / 255, [a, b, k] = L < .5 ? [dark, acc, L * 2] : [acc, bright, (L - .5) * 2];
        p[i] = a[0] + (b[0] - a[0]) * k; p[i + 1] = a[1] + (b[1] - a[1]) * k; p[i + 2] = a[2] + (b[2] - a[2]) * k;
      }
      x.putImageData(d, 0, 0); iconThemed.set(key, c.toDataURL()); res();
    };
    img.onerror = () => res(); img.src = src;
  });
}
async function ensureIcons(list) {
  const want = [...new Set(list.map(a => a.id))].filter(id => !iconRaw.has(id));
  if (want.length) { try { const got = await invoke('app_icons', { ids: want }); want.forEach(id => iconRaw.set(id, got[id] || '')); } catch { return; } }
  await Promise.all(list.map(a => themeIcon(a.id)));
}
const initials = name => (name.replace(/[^\p{L}\p{N} ]/gu, ' ').trim().split(/\s+/).slice(0, 2).map(w => [...w][0]).join('') || '?').toUpperCase();
const appIcon = a => { const u = iconThemed.get(themeKey + '|' + a.id); return u ? `<img src="${u}" alt="">` : `<span class="badge">${esc(initials(a.name))}</span>`; };
async function loadApps() {
  try { appList = await invoke('apps_top', { n: 16 }); } catch { return; }
  if (!focus && !adding) renderApps();
  await ensureIcons(appList);
  if (!focus && !adding) renderApps();
}
function renderApps() {
  $('fH').textContent = 'APPS';
  $('fmeta').textContent = 'Click to open · right-click a pinned app to take it off';
  const tile = a => `<button type="button" class="atile" data-app="${appList.indexOf(a)}" title="${esc(a.name)}${a.pinned ? ' · pinned' : ''}">${appIcon(a)}<span dir="auto">${esc(a.name)}</span>${a.pinned ? '<i class="apin"></i>' : ''}</button>`;
  const pins = appList.filter(a => a.pinned), most = appList.filter(a => !a.pinned);
  $('fbody').innerHTML = `<div class="agrid">${pins.length ? '<h3>PINNED</h3>' + pins.map(tile).join('') : ''}${most.length ? `<h3>${pins.length ? 'MOST USED' : 'YOUR APPS'}</h3>` + most.map(tile).join('') : ''}
    <button type="button" class="atile add" data-add><b>+</b><span>ADD APP</span></button></div>`;
}
async function renderAdd(q) {
  adding = { q };
  $('fH').textContent = 'ADD AN APP'; $('fmeta').textContent = 'Type its name, then click it';
  if (!$('addq')) $('fbody').innerHTML = `<div class="aadd"><div class="aq"><input id="addq" placeholder="App name" spellcheck="false" autocomplete="off"><button type="button" data-addx>CANCEL</button></div><div class="agrid" id="addres"></div></div>`;
  const inp = $('addq'); if (document.activeElement !== inp) { inp.value = q; inp.focus(); }
  let found = []; if (q.trim()) { try { found = await invoke('apps_search', { q }); } catch { /* none */ } }
  if (!adding || adding.q !== q) return;
  adding.found = found; await ensureIcons(found);
  if (!adding || adding.q !== q) return;
  $('addres').innerHTML = found.length ? found.map((a, i) => `<button type="button" class="atile" data-pick="${i}">${appIcon(a)}<span dir="auto">${esc(a.name)}</span>${a.pinned ? '<i class="apin"></i>' : ''}</button>`).join('')
    : `<p class="cempty">${q.trim() ? 'No app by that name.' : ''}</p>`;
}
const appsChanged = () => { window.__TAURI__.event.emit('apps-changed').catch(() => {}); };
$('fbody').addEventListener('click', async e => {
  if (focus) return;
  const t = e.target.closest('[data-app],[data-add],[data-pick],[data-addx]'); if (!t) return;
  if (t.dataset.add !== undefined) { renderAdd(''); return; }
  if (t.dataset.addx !== undefined) { adding = null; renderApps(); return; }
  if (t.dataset.pick !== undefined) {
    const a = adding.found[+t.dataset.pick];
    try { await invoke('pin_app', { id: a.id, on: true }); } catch { /* keep going */ }
    adding = null; appsChanged(); await loadApps(); return;
  }
  const a = appList[+t.dataset.app];
  try { await invoke('launch_app', { id: a.id, name: a.name }); } catch { /* not found */ }
  setTimeout(loadApps, 1500);
});
$('fbody').addEventListener('contextmenu', async e => {
  e.preventDefault();
  const t = e.target.closest('[data-app]'); if (!t || focus) return;
  const a = appList[+t.dataset.app]; if (!a.pinned) return;
  try { await invoke('pin_app', { id: a.id, on: false }); } catch { /* fine */ }
  appsChanged(); loadApps();
});
$('fbody').addEventListener('input', e => { if (e.target.id === 'addq') renderAdd(e.target.value); });
$('fbody').addEventListener('keydown', e => { if (e.target.id === 'addq' && e.key === 'Escape') { adding = null; renderApps(); } });
addEventListener('contextmenu', e => e.preventDefault());

// ---------------------------------------------------------------- what the main screen points at
const QL_IMG = 'jpg jpeg png gif webp bmp svg ico avif'.split(' '), QL_VID = 'mp4 webm mov m4v ogv'.split(' '), QL_AUD = 'mp3 wav ogg m4a flac aac opus'.split(' ');
const QL_OFFICE = 'docx xlsx xlsm pptx'.split(' ');
const NOT_TEXT = /^(exe|dll|msi|zip|rar|7z|iso|bin|dat|db|sys|lnk|doc|xls|ppt|psd|ai|mkv|avi|heic|tif|tiff|raw)$/;
async function showFocus(f) {
  focus = f; const my = ++focusSeq;
  if (!f) { if (adding) renderAdd(adding.q); else renderApps(); return; }
  const isDir = f.kind === K.DIR || f.kind === K.TOOL || f.kind === K.LINK, ext = isDir ? '' : (f.name.split('.').pop() || '').toLowerCase();
  $('fH').textContent = isDir ? 'FOLDER' : (ext || 'file').toUpperCase();
  $('fmeta').innerHTML = `<b dir="auto">${esc(f.name)}</b><span dir="auto">${esc(f.path)} · ${isDir ? '' : fmt(f.size) + ' · '}${day(f.mtime)}</span>`;
  const put = html => { if (my === focusSeq) $('fbody').innerHTML = html; };
  let src = convertFileSrc(f.path);
  // inside an archive (<archive>|<path inside>): shown from a copy taken out of it
  if (f.path.includes('|') && (QL_IMG.includes(ext) || ext === 'pdf' || QL_VID.includes(ext) || QL_AUD.includes(ext))) {
    try { src = convertFileSrc(await invoke('inside_path', { path: f.path })); } catch { put('<div class="cempty">No preview for this one.</div>'); return; }
    if (my !== focusSeq) return;
  }
  if (isDir && f.id != null) {
    put('<div class="cempty">Loading…</div>');
    try { const items = await invoke('folder_items', { id: f.id }); put(items.length ? `<div class="qlf">${items.map(c => `<div><span class="k t">${esc(extOf(c.name, c.kind))}</span><span dir="auto">${esc(c.name)}</span><small>${c.kind === K.FILE ? fmt(c.size) : num(c.count) + (c.count === 1 ? ' item' : ' items')}</small></div>`).join('')}</div>` : '<div class="cempty">This folder is empty.</div>'); }
    catch (e) { put(`<div class="cempty">${esc(String(e))}</div>`); }
  } else if (QL_IMG.includes(ext)) put(`<img class="qli" src="${src}" alt="">`);
  else if (ext === 'pdf') put(`<iframe class="qlp" src="${src}#toolbar=0&view=FitH" title="PDF preview"></iframe>`);
  else if (QL_VID.includes(ext)) put(`<video class="qli" src="${src}" controls muted></video>`);
  else if (QL_AUD.includes(ext)) put(`<div class="cempty"><audio src="${src}" controls></audio></div>`);
  else if (QL_OFFICE.includes(ext)) {
    put('<div class="cempty">Reading…</div>');
    try {
      const o = await invoke('preview_office', { path: f.path });
      if (o.kind === 'sheet') put(`<div class="qls"><table>${o.rows.map(r => `<tr>${r.map(c => `<td dir="auto">${esc(c)}</td>`).join('')}</tr>`).join('')}</table></div>`);
      else if (o.kind === 'slides') put(`<div class="qld">${o.slides.map((s, i) => `<section><i>SLIDE ${i + 1}</i>${s.map(p => `<p dir="auto">${esc(p)}</p>`).join('')}</section>`).join('')}</div>`);
      else put(`<div class="qld">${o.paras.map(p => `<p dir="auto">${esc(p)}</p>`).join('') || '<p>No text in this document.</p>'}</div>`);
    } catch (e) { put(`<div class="cempty">${esc(String(e))}</div>`); }
  } else if (!isDir && !NOT_TEXT.test(ext) && f.size < 2e6) {
    put('<div class="cempty">Reading…</div>');
    try { const t = await invoke('preview_text', { path: f.path }); put(`<pre class="qlt" dir="auto">${esc(t.text)}</pre>`); }
    catch { put(`<div class="cempty">No preview for this type.</div>`); }
  } else put(`<div class="cempty">No preview for this type.</div>`);
}

// ---------------------------------------------------------------- news
let newsTimer = null, newsItems = [];
async function renderNewsCard() {
  clearTimeout(newsTimer);
  const on = !!settings.news;
  $('newsCard').hidden = !on;
  document.querySelector('.cgrid').classList.toggle('nonews', !on);
  if (!on) return;
  let items = [];
  try { items = await invoke('news', { feeds: settings.news_feeds || [] }); } catch { /* offline */ }
  newsItems = items; renderDay();
  $('nlist').innerHTML = items.slice(0, 30).map((n, i) => `<li><button type="button" data-n="${i}"><small>${esc(n.source)}</small><b dir="auto">${esc(n.title)}</b></button></li>`).join('') || '<li class="cempty">No headlines right now.</li>';
  $('nlist').onclick = e => { const b = e.target.closest('[data-n]'); if (b) invoke('open_link', { url: items[+b.dataset.n].link }).catch(() => {}); };
  newsTimer = setTimeout(renderNewsCard, 15 * 60 * 1000);
}

// ---------------------------------------------------------------- the screen saver
function setSaver(on) {
  if (on === saverOn) return;
  saverOn = on; saverT0 = performance.now(); saverPt = null;
  document.body.classList.toggle('saver', on); $('csaver').hidden = !(on || role === 'clock');
  tickClock(); tickStats();
  clearInterval(dayTimer);
  if (on) { renderDay(); dayTimer = setInterval(renderDay, 10000); vizLast = 0; requestAnimationFrame(drawViz); }
}

// ---------------------------------------------------------------- your day (the screen saver, one side)
// the date, what changed on the PC today and the headlines, turning every 20 s; this PC's own sections
// (dayParts) add theirs on top
let dayTimer = null;
const dayParts = [];
async function renderDay() {
  if (!saverOn) return;
  const d = new Date(), t = todayInfo, s = n => n === 1 ? '' : 's';
  let html = `<h2>YOUR DAY</h2><p class="ddate">${esc(d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' }))}</p>`;
  for (const part of dayParts) { try { html += (await part()) || ''; } catch { /* that part is unavailable */ } }
  if (t) html += `<div class="dblk"><h3>ON THIS PC TODAY</h3><p class="dbig">${t.total ? `<b>${num(t.total)}</b> file${s(t.total)} changed in ${num(t.places)} place${s(t.places)}` : 'A quiet day: no files changed yet.'}</p>`
    + (t.top.length ? `<ul class="dlist">${t.top.map(([n, c]) => `<li><span dir="auto">${esc(n)}</span><em>${num(c)}</em></li>`).join('')}</ul>` : '') + '</div>';
  if (settings.news && newsItems.length) {
    const from = Math.floor(Date.now() / 20000) * 3 % newsItems.length, pick = [0, 1, 2].map(i => newsItems[(from + i) % newsItems.length]);
    html += `<div class="dblk"><h3>HEADLINES</h3><ul class="dlist dnews">${pick.map(n => `<li><small>${esc(n.source)}</small><b dir="auto">${esc(n.title)}</b></li>`).join('')}</ul></div>`;
  }
  if (saverOn) $('sday').innerHTML = html;
}

// ---------------------------------------------------------------- the music visualizer (the other side)
// a ring of bars around a soft core, from what the PC is playing (48 bands from the Rust side, about 30
// a second); bass at the top, treble at the bottom, the same on both halves. Nothing playing: a slow,
// calm breath.
const vizT = new Float32Array(48), vizV = new Float32Array(48);
let vizLast = 0;
listen('audio', e => { const b = e.payload.bands || []; for (let i = 0; i < 48; i++) vizT[i] = (b[i] || 0) / 255; });
// the line (settings: Music on the other screens -> LINE): one smooth line across that rises into peaks
// with the sound - the bass on the left, the treble on the right - and under it the track, as Windows'
// media controls tell it (Spotify, a YouTube tab...)
let track = null, trackAt = 0;
function fitText(g, s, w) {
  if (g.measureText(s).width <= w) return s;
  let lo = 0, hi = s.length;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (g.measureText(s.slice(0, m) + '…').width <= w) lo = m; else hi = m - 1; }
  return s.slice(0, lo) + '…';
}
function drawLine(g, W, H, now, quiet) {
  if (now - trackAt > 3000) { trackAt = now; invoke('now_playing').then(r => { track = r; }).catch(() => { track = null; }); }
  const portrait = H > W, x0 = portrait ? W * .08 : W * .4, x1 = portrait ? W * .92 : W * .95;
  const cy = portrait ? H * .3 : H * .5, A = portrait ? H * .1 : H * .14, n = 64, tt = now / 1000;
  const acc = skyRgb(sky.acc), lit = skyRgb(sky.lit);
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const f = i / n * 47, k = Math.floor(f), b = vizV[Math.min(47, k + 1)];          // between two bands
    const v = quiet ? .015 * (1 + Math.sin(tt * 1.2 + i * .25)) : Math.pow(vizV[k] + (b - vizV[k]) * (f - k), 2);
    const ends = Math.min(1, i / (n * .08), (n - i) / (n * .08));                    // settles flat at both ends
    pts.push([x0 + (x1 - x0) * i / n, cy - v * A * ends]);
  }
  // one smooth stroke through the points
  g.beginPath(); g.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < n; i++) g.quadraticCurveTo(pts[i][0], pts[i][1], (pts[i][0] + pts[i + 1][0]) / 2, (pts[i][1] + pts[i + 1][1]) / 2);
  g.lineTo(pts[n][0], pts[n][1]);
  const fade = g.createLinearGradient(x0, 0, x1, 0);
  fade.addColorStop(0, `rgba(${acc},0)`); fade.addColorStop(.25, `rgba(${acc},.9)`); fade.addColorStop(.75, `rgba(${acc},.9)`); fade.addColorStop(1, `rgba(${acc},0)`);
  g.strokeStyle = fade; g.lineWidth = 1.5; g.shadowColor = `rgba(${acc},.6)`; g.shadowBlur = 6;
  g.stroke(); g.shadowBlur = 0;
  // the track, one quiet line: title - artist (dimmer while paused)
  if (track && track.title) {
    const s = track.artist ? `${track.title} — ${track.artist}` : track.title;
    g.textAlign = 'center'; g.textBaseline = 'top';
    g.font = `300 ${Math.round(Math.min(20, H * .02))}px "Bahnschrift Light", Bahnschrift, "Segoe UI", sans-serif`;
    g.fillStyle = `rgba(${lit},${track.playing ? .85 : .4})`;
    g.fillText(fitText(g, s, (x1 - x0) * .8), (x0 + x1) / 2, cy + A + 28);
  }
}
function drawViz(now) {
  if (!saverOn) return;
  requestAnimationFrame(drawViz);
  const dt = vizLast ? Math.min(.1, (now - vizLast) / 1000) : .016; vizLast = now;
  const cv = $('viz'), W = innerWidth, H = innerHeight, dpr = Math.min(2, devicePixelRatio || 1);
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
  let energy = 0;
  for (let i = 0; i < 48; i++) {
    const up = vizT[i] > vizV[i], rate = up ? 18 : 5;              // rises fast, falls slowly
    vizV[i] += (vizT[i] - vizV[i]) * Math.min(1, rate * dt); energy += vizV[i];
  }
  energy /= 48;
  const quiet = energy < .03, tt = now / 1000;
  if (settings.viz === 'line') { drawLine(g, W, H, now, quiet); return; }
  const portrait = H > W, cx = portrait ? W / 2 : W * .67, cy = portrait ? H * .34 : H / 2;
  const R = Math.min(portrait ? W * .22 : W * .13, H * (portrait ? .16 : .19));
  const bass = (vizV[0] + vizV[1] + vizV[2] + vizV[3] + vizV[4]) / 5, beat = quiet ? .5 + .5 * Math.sin(tt * .8) : bass;
  // the core: a soft glow that swells with the bass
  const glow = g.createRadialGradient(cx, cy, 0, cx, cy, R * (1.05 + beat * .25));
  glow.addColorStop(0, `rgba(${skyRgb(sky.acc)},${(quiet ? .08 : .14) + beat * .18})`); glow.addColorStop(1, `rgba(${skyRgb(sky.acc)},0)`);
  g.fillStyle = glow; g.beginPath(); g.arc(cx, cy, R * 1.3, 0, Math.PI * 2); g.fill();
  g.strokeStyle = `rgba(${skyRgb(sky.acc)},.35)`; g.lineWidth = 1; g.beginPath(); g.arc(cx, cy, R * .94, 0, Math.PI * 2); g.stroke();
  // the bars: 96 around the ring, mirrored left and right
  const n = 96, w = Math.max(2, R * Math.PI * 2 / n * .42);
  g.lineCap = 'round'; g.lineWidth = w;
  for (let i = 0; i < n; i++) {
    const k = i < 48 ? i : 95 - i;
    // a curve on the level, so loud parts stand out instead of every bar sitting near the top
    const v = quiet ? .05 + .035 * (1 + Math.sin(tt * 1.1 + i * .2)) : Math.pow(vizV[k], 1.5);
    const a = -Math.PI / 2 + (i + .5) / n * Math.PI * 2, r1 = R + 4 + v * R * .8;
    g.strokeStyle = `rgba(${skyRgb(v > .6 ? sky.lit : sky.acc)},${.35 + v * .65})`;
    g.beginPath(); g.moveTo(cx + Math.cos(a) * R, cy + Math.sin(a) * R); g.lineTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1); g.stroke();
  }
  // an inner wave tracing the same bands
  g.strokeStyle = `rgba(${skyRgb(sky.lit)},.4)`; g.lineWidth = 1.2; g.beginPath();
  for (let i = 0; i <= n; i++) {
    const k = (i % n) < 48 ? i % n : 95 - (i % n), v = quiet ? .03 * Math.sin(tt * 1.6 + i * .33) : Math.pow(vizV[k], 1.5);
    const a = -Math.PI / 2 + i / n * Math.PI * 2, r = R * (.78 + v * .14);
    if (i) g.lineTo(cx + Math.cos(a) * r, cy + Math.sin(a) * r); else g.moveTo(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
  }
  g.stroke();
}
const endSaver = () => { if (saverOn && performance.now() - saverT0 > 1500) invoke('exit_saver'); };
['keydown', 'pointerdown', 'wheel'].forEach(ev => addEventListener(ev, endSaver, true));
// saverHolds: while one says so (the main screen has something to reach with the mouse), moving it here
// ends nothing either
const saverHolds = [];
addEventListener('pointermove', e => {
  if (!saverOn || saverHolds.some(f => f())) return;
  if (!saverPt) { saverPt = [e.screenX, e.screenY]; return; }
  if (Math.hypot(e.screenX - saverPt[0], e.screenY - saverPt[1]) > 12) endSaver();
}, true);

// ---------------------------------------------------------------- wiring
function setRole(r) {
  role = ['all', 'focus', 'status', 'clock'].includes(r) ? r : 'all';
  document.body.dataset.role = role;
  $('csaver').hidden = !(saverOn || role === 'clock');
  $('cnote').textContent = { all: 'OTHER SCREEN', focus: 'PREVIEW · TODAY', status: 'HEALTH · NEWS', clock: '' }[role];
  tickClock(); tickStats();
}
setRole(role);
window.__TAURI__.webviewWindow.getCurrentWebviewWindow().listen('companion-role', e => setRole(e.payload));
listen('orbis-focus', e => showFocus(e.payload || null));
$('coff').onclick = () => invoke('companion_off').catch(() => {});
listen('orbis-theme', e => applyTheme(e.payload));
listen('saver', e => setSaver(!!e.payload));
listen('orbis-lock', e => document.body.classList.toggle('olock', !!e.payload));
listen('prefs-changed', () => loadStatus());
let actDeb = null;
listen('fs-activity', () => { clearTimeout(actDeb); actDeb = setTimeout(refreshToday, 4000); });
listen('index-built', () => refreshToday());
// the second screen should not take the keyboard: anything typed here goes to the main view's search
addEventListener('keydown', e => { if (!saverOn && e.key.length === 1 && !e.ctrlKey && !e.altKey && !(e.target && e.target.tagName === 'INPUT')) invoke('companion_type', { key: e.key }).catch(() => {}); });
listen('icons-ready', () => { iconRaw.clear(); iconThemed.clear(); loadApps(); });
listen('apps-changed', () => loadApps());

// ---------------------------------------------------------------- this screen's bar
// With Orbis full screen on another screen, this screen has its own bar with the windows open on it, as
// Windows' taskbar does: the main screen works out the buttons and sends them, and this page sends the clicks
// back (the main screen does everything: bringing windows up, the menus' actions).
const myLabel = window.__TAURI__.webviewWindow.getCurrentWebviewWindow().label;
document.body.insertAdjacentHTML('beforeend', '<nav class="dock" id="dock" aria-label="Taskbar"></nav><div class="tbpop" id="tbpop" hidden></div><div class="tbmenu" id="tbmenu" role="menu" hidden></div>');
let half = { items: {} }, geoT = 0, popFor = null, popT = 0, hideT = 0;
const sendGeo = () => window.__TAURI__.event.emit('bar-geo', { label: myLabel, x: screenX, y: screenY, w: innerWidth, h: innerHeight }).catch(() => {});
const barDo = a => window.__TAURI__.event.emit('bar-do', a).catch(() => {});
listen('bar-ask', sendGeo);
addEventListener('resize', () => { clearTimeout(geoT); geoT = setTimeout(sendGeo, 300); });
setTimeout(sendGeo, 300);
listen('bar-half', e => {
  const b = ((e.payload || {}).bars || {})[myLabel], d = $('dock'), on = !!(b && b.html);
  half = on ? b : { items: {} };
  d.innerHTML = on ? b.html : '';
  document.body.classList.toggle('barhalf', on);
  if (!on) { $('tbpop').hidden = true; $('tbmenu').hidden = true; popFor = null; }
  else if (popFor) showPop(popFor);
});
const anchor = (el, box) => { const r = el.getBoundingClientRect(), w = box.offsetWidth; box.style.left = Math.max(8, Math.min(innerWidth - w - 8, r.left + r.width / 2 - w / 2)) + 'px'; box.style.bottom = (innerHeight - r.top + 8) + 'px'; };
const tbEl = key => $('dock').querySelector(`[data-tb="${CSS.escape(key)}"]`);
function showPop(key) {
  const it = half.items[key], el = tbEl(key), p = $('tbpop');
  if (!it || !el || !it.wins.length) { p.hidden = true; popFor = null; return; }
  popFor = key;
  p.innerHTML = `<div class="tbph">${esc(it.name)}</div>` + it.wins.map(w => `<div class="tbpw${w.active ? ' front' : ''}${w.flashing ? ' flash' : ''}" data-hw="${w.hwnd}"><span dir="auto">${esc(w.title)}</span>${w.minimized ? '<small>minimised</small>' : ''}<button type="button" data-hwx="${w.hwnd}" aria-label="Close ${esc(w.title)}">×</button></div>`).join('');
  p.hidden = false; anchor(el, p);
}
$('dock').addEventListener('mouseover', e => {
  const b = e.target.closest('[data-tb]'); clearTimeout(hideT);
  if (!b || popFor === b.dataset.tb) return;
  clearTimeout(popT); popT = setTimeout(() => showPop(b.dataset.tb), $('tbpop').hidden ? 450 : 60);
});
const popLeave = () => { clearTimeout(popT); hideT = setTimeout(() => { $('tbpop').hidden = true; popFor = null; }, 300); };
$('dock').addEventListener('mouseleave', popLeave);
$('tbpop').addEventListener('mouseenter', () => clearTimeout(hideT));
$('tbpop').addEventListener('mouseleave', popLeave);
$('tbpop').addEventListener('click', e => {
  const x = e.target.closest('[data-hwx]'); if (x) { barDo({ act: 'close', hwnd: +x.dataset.hwx }); return; }
  const r = e.target.closest('[data-hw]'); if (r) barDo({ act: 'win', hwnd: +r.dataset.hw });
});
$('dock').addEventListener('mousedown', e => { if (e.button === 1) e.preventDefault(); });
$('dock').addEventListener('auxclick', e => { const b = e.target.closest('[data-tb]'); if (b && e.button === 1) barDo({ act: 'click', key: b.dataset.tb, button: 1 }); });
$('dock').addEventListener('click', e => { const b = e.target.closest('[data-tb]'); if (b) barDo({ act: 'click', key: b.dataset.tb, shift: e.shiftKey }); });
// the right-click menu, as on the main screen: the app's recent files at the top (fetched here), then the
// main screen's actions for it
const FILE_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 1.5h5.2L12.5 4.8v9.7h-8.5z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M9 1.7v3.3h3.3" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>';
const jumpsMemo = new Map(), fileIcons = new Map();
function jumpsFor(id) {
  if (!id) return Promise.resolve([]);
  const c = jumpsMemo.get(id); if (c && Date.now() - c.at < 30000) return c.p;
  const p = invoke('jump_list', { appId: id }).catch(() => []);
  jumpsMemo.set(id, { at: Date.now(), p }); return p;
}
const menuHtml = (menu, jumps) => (jumps.length ? '<div class="tbmh">Recent</div>' + jumps.map((j, i) => `<button type="button" class="tbmj" data-tj="${i}" title="${esc(j.path)}"><i class="tbmi" data-ic="${esc(j.path)}">${FILE_SVG}</i><span dir="auto">${esc(j.name)}</span></button>`).join('') + '<i class="tbmsep"></i>' : '')
  + menu.map(([k, l, ic]) => `<button type="button" data-tm="${esc(k)}"><i class="tbmi">${ic || ''}</i><span dir="auto">${esc(l)}</span></button>`).join('');
function menuIcons(m) {
  const els = [...m.querySelectorAll('[data-ic]')], want = [...new Set(els.map(e => e.dataset.ic))].filter(k => !fileIcons.has(k));
  const put = () => els.forEach(e => { const u = fileIcons.get(e.dataset.ic); if (u) e.innerHTML = `<img src="${u}" alt="">`; });
  put();
  if (want.length) { want.forEach(k => fileIcons.set(k, '')); invoke('taskbar_icons', { keys: want }).then(r => { for (const k in r) fileIcons.set(k, r[k]); put(); }).catch(() => {}); }
}
let menuJumps = [];
$('dock').addEventListener('contextmenu', async e => {
  const b = e.target.closest('[data-tb]'), it = b && half.items[b.dataset.tb]; if (!it) return;
  const m = $('tbmenu'), key = b.dataset.tb;
  $('tbpop').hidden = true; popFor = null; menuJumps = [];
  m.dataset.key = key; m.innerHTML = menuHtml(it.menu, []); m.hidden = false; anchor(b, m);
  const j = await jumpsFor(it.jump);
  if (m.hidden || m.dataset.key !== key || !j.length) return;
  menuJumps = j; m.innerHTML = menuHtml(it.menu, j); anchor(b, m); menuIcons(m);
});
$('dock').addEventListener('mouseover', e => { const b = e.target.closest('[data-tb]'), it = b && half.items[b.dataset.tb]; if (it) jumpsFor(it.jump); });
$('tbmenu').addEventListener('click', e => {
  const m = $('tbmenu'), j = e.target.closest('[data-tj]');
  if (j) { const x = menuJumps[+j.dataset.tj]; m.hidden = true; if (x) invoke('jump_open', { path: x.path, args: x.args }).catch(() => {}); return; }
  const b = e.target.closest('[data-tm]'); if (!b) return;
  m.hidden = true; barDo({ act: 'menu', key: m.dataset.key, k: b.dataset.tm });
});
addEventListener('keydown', e => {
  const m = $('tbmenu'); if (m.hidden) return;
  if (e.key === 'Escape') m.hidden = true;
  else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    const bs = [...m.querySelectorAll('button')], i = bs.indexOf(document.activeElement);
    const n = e.key === 'ArrowDown' ? (i + 1) % bs.length : (i <= 0 ? bs.length : i) - 1;
    if (bs[n]) bs[n].focus();
  } else return;
  e.preventDefault(); e.stopImmediatePropagation();
}, true);
addEventListener('blur', () => { $('tbmenu').hidden = true; });
addEventListener('mousedown', e => { if (!e.target.closest('#tbmenu')) $('tbmenu').hidden = true; }, true);

paintSky(); loadStatus(); loadApps(); tickClock(); tickStats(); refreshToday();
setInterval(tickClock, 1000);
setInterval(tickStats, 2000);
setInterval(refreshToday, 60 * 1000);
setInterval(() => { loadStatus(); if (!adding) loadApps(); }, 5 * 60 * 1000);
