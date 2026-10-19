// Orbis on a second screen (the "companion"): while the main screen shows the globe, this one shows
// the PC's health, today's activity, a large preview of whatever the main screen points at (the
// result under the arrows, or the one you picked), and the news. During the screen saver it shows a
// big clock and the health, so no screen is left showing the desktop. It reads the same data as the
// main view; nothing here changes anything.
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
let settings = {}, saverOn = false, saverT0 = 0, saverPt = null, cpuHist = [], focus = null, focusSeq = 0, recent = [];

function applyTheme(key) {
  const t = THEMES[key] || THEMES.ice, st = document.documentElement.style;
  for (const v of ['bg', 'bg2', 'grid', 'acc', 'lit', 'ink', 'dim', 'panel', 'line', 'heat']) st.setProperty('--' + v, t[v]);
  document.documentElement.classList.toggle('light', !!t.light);
  sky = t; paintSky();
}
// each screen its own stars: the seed comes from where the screen is
let sky = THEMES.ice;
const paintSky = () => drawSky($('bg'), sky, innerWidth, innerHeight, 20261017 + Math.abs(screenX * 7 + screenY * 13) + 1);
addEventListener('resize', paintSky);
async function loadStatus() {
  try {
    const st = await invoke('status');
    settings = st.settings; applyTheme(st.settings.theme);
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
  $('facts').textContent = `UP ${upFor(s.uptime).toUpperCase()}`;
}

// ---------------------------------------------------------------- today
let todayBusy = false;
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
    $('tfold').innerHTML = [...byFolder].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([n, c]) => `<li><span dir="auto">${esc(n)}</span><em>${num(c)}</em></li>`).join('');
    recent = r.files.slice(0, 40);
    if (!focus) renderRecent();
  } catch { /* the index is still loading */ }
  todayBusy = false;
}
const pathOf = chain => { const c = chain.filter(x => x.kind !== K.ROOT); return c.length ? c[0].name + '\\' + c.slice(1).map(x => x.name).join('\\') : ''; };
function renderRecent() {
  $('fH').textContent = 'RECENT CHANGES'; $('fmeta').textContent = 'The newest files today. Point at a result on the main screen to see it here.';
  $('fbody').innerHTML = recent.length ? `<div class="recent">${recent.map(h => { const p = pathOf(h.chain); return `<div title="${esc(p)}"><span class="k">${esc(extOf(h.chain[h.chain.length - 1].name, h.kind))}</span><span><b dir="auto">${esc(h.chain[h.chain.length - 1].name)}</b><small dir="auto">${esc(p.slice(0, p.lastIndexOf('\\')))}</small></span><em>${new Date(h.mtime * 1000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}</em></div>`; }).join('')}</div>`
    : '<div class="cempty">Nothing has changed yet today.</div>';
}

// ---------------------------------------------------------------- what the main screen points at
const QL_IMG = 'jpg jpeg png gif webp bmp svg ico avif'.split(' '), QL_VID = 'mp4 webm mov m4v ogv'.split(' '), QL_AUD = 'mp3 wav ogg m4a flac aac opus'.split(' ');
const QL_OFFICE = 'docx xlsx xlsm pptx'.split(' ');
const NOT_TEXT = /^(exe|dll|msi|zip|rar|7z|iso|bin|dat|db|sys|lnk|doc|xls|ppt|psd|ai|mkv|avi|heic|tif|tiff|raw)$/;
async function showFocus(f) {
  focus = f; const my = ++focusSeq;
  if (!f) { renderRecent(); return; }
  const isDir = f.kind === K.DIR || f.kind === K.TOOL || f.kind === K.LINK, ext = isDir ? '' : (f.name.split('.').pop() || '').toLowerCase();
  $('fH').textContent = isDir ? 'FOLDER' : (ext || 'file').toUpperCase();
  $('fmeta').innerHTML = `<b dir="auto">${esc(f.name)}</b><span dir="auto">${esc(f.path)} · ${isDir ? '' : fmt(f.size) + ' · '}${day(f.mtime)}</span>`;
  const put = html => { if (my === focusSeq) $('fbody').innerHTML = html; }, src = convertFileSrc(f.path);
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
let newsTimer = null;
async function renderNewsCard() {
  clearTimeout(newsTimer);
  const on = !!settings.news;
  $('newsCard').hidden = !on;
  document.querySelector('.cgrid').classList.toggle('nonews', !on);
  if (!on) return;
  let items = [];
  try { items = await invoke('news', { feeds: settings.news_feeds || [] }); } catch { /* offline */ }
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
}
const endSaver = () => { if (saverOn && performance.now() - saverT0 > 1500) invoke('exit_saver'); };
['keydown', 'pointerdown', 'wheel'].forEach(ev => addEventListener(ev, endSaver, true));
addEventListener('pointermove', e => {
  if (!saverOn) return;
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
listen('prefs-changed', () => loadStatus());
let actDeb = null;
listen('fs-activity', () => { clearTimeout(actDeb); actDeb = setTimeout(refreshToday, 4000); });
listen('index-built', () => refreshToday());
// the second screen should not take the keyboard: anything typed here goes to the main view's search
addEventListener('keydown', e => { if (!saverOn && e.key.length === 1 && !e.ctrlKey && !e.altKey) invoke('companion_type', { key: e.key }).catch(() => {}); });

paintSky(); loadStatus(); tickClock(); tickStats(); refreshToday();
setInterval(tickClock, 1000);
setInterval(tickStats, 2000);
setInterval(refreshToday, 60 * 1000);
