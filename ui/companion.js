// Orbis on a second screen (the "companion"): while the main screen shows the globe, this one shows
// the PC's health (with the network, the busiest programs and Eject), the windows open now (or, while the
// main screen points at a result, a large preview of it), today (timers, drives at work, the files you
// changed), every app in one long list, what is playing, and the news. During the screen saver (the main screen has the clock and the health)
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
    document.body.classList.toggle('olock', !!(st.saver_active && st.saver_lock));   // opened during it: the lock line too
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
// timers and alarms (with Stop / Snooze), the drives busy copying now, and the files you changed today as a
// list to open (the newest first; programs' own housekeeping files left out)
let todayBusy = false, todayInfo = null;
async function refreshToday() {
  if (todayBusy) return; todayBusy = true;
  try {
    const sod = new Date(); sod.setHours(0, 0, 0, 0);
    const r = await invoke('activity', { from: Math.floor(sod / 1000), to: Math.floor(Date.now() / 1000) + 60, tz: -sod.getTimezoneOffset() });
    const byFolder = new Map();
    for (const h of r.files) { const f = h.chain[h.chain.length - 2]; if (f) byFolder.set(f.name, (byFolder.get(f.name) || 0) + 1); }
    $('tsum').innerHTML = r.total ? `<b>${num(r.total)}</b> file${r.total === 1 ? '' : 's'} changed in <b>${num(r.folders.length)}</b> place${r.folders.length === 1 ? '' : 's'} today` : 'A quiet day so far: no files changed.';
    const mine = r.files.filter(h => h.kind === K.FILE && !h.tooling && !h.noisy).sort((a, b) => b.mtime - a.mtime).slice(0, 14);
    $('tfiles').innerHTML = mine.map(h => {
      // the folder from the drive on (the index's top level is the PC's name)
      const name = h.chain[h.chain.length - 1].name, up = h.chain.slice(0, -1), d = up.findIndex(c => /^[a-z]:$/i.test(c.name)), where = up.slice(Math.max(0, d)).map(c => c.name).join('\\');
      const t = new Date(h.mtime * 1000);
      return `<li><button type="button" data-fid="${h.id}" title="${esc(where + '\\' + name)}"><span class="k t">${esc(extOf(name, K.FILE))}</span><span class="tn"><b dir="auto">${esc(name)}</b><small dir="auto">${esc(where)}</small></span><em>${hm(t)} ${ampm(t)}</em></button></li>`;
    }).join('');
    const top = [...byFolder].sort((a, b) => b[1] - a[1]);
    todayInfo = { total: r.total, places: r.folders.length, top: top.slice(0, 3) };
    renderDay();
  } catch { /* the index is still loading */ }
  todayBusy = false;
}
$('tfiles').addEventListener('click', e => { const b = e.target.closest('[data-fid]'); if (b) invoke('open_item', { id: +b.dataset.fid }).catch(() => {}); });
// timers and alarms: the same ones as the main screen (Ctrl+T there), counting down here
let timers = [];
const tmLeft = t => Math.max(0, t.due - Date.now());
const tmClock = ms => { const s = Math.ceil(ms / 1000), h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${m}:${String(x).padStart(2, '0')}`; };
function renderTimers() {
  const el = $('ttimers');
  if (!timers.length) { el.innerHTML = ''; el.hidden = true; return; }
  el.hidden = false;
  el.innerHTML = timers.map(t => {
    const ring = t.ringing, left = tmLeft(t), span = Math.max(1, t.due - t.set_at), p = ring ? 1 : 1 - left / span;
    const when = t.kind === 'alarm' ? new Date(t.due) : null;
    return `<div class="tmr${ring ? ' ring' : ''}"><div class="tmt"><b>${ring ? 'RINGING' : t.kind === 'alarm' ? `${hm(when)} ${ampm(when)}` : tmClock(left)}</b><span dir="auto">${esc(t.label || (t.kind === 'alarm' ? 'Alarm' : 'Timer'))}</span></div>
      <i class="tmp"><i style="width:${(p * 100).toFixed(1)}%"></i></i><div class="tmb">${ring ? `<button type="button" data-snz="${t.id}">SNOOZE</button>` : ''}<button type="button" data-stop="${t.id}">${ring ? 'STOP' : 'CANCEL'}</button></div></div>`;
  }).join('');
}
$('ttimers').addEventListener('click', e => {
  const s = e.target.closest('[data-stop]'), z = e.target.closest('[data-snz]');
  if (s) invoke('timer_cancel', { id: +s.dataset.stop }).catch(() => {});
  if (z) invoke('timer_snooze', { id: +z.dataset.snz, minutes: 5 }).catch(() => {});
});
listen('timers', e => { timers = e.payload || []; renderTimers(); });
invoke('timers_list').then(t => { timers = t || []; renderTimers(); }).catch(() => {});
setInterval(() => { if (timers.length && !saverOn) renderTimers(); }, 1000);
// the drives busy now (copying, saving, freeing): what the main screen's "running now" bar shows, per drive
const ioAvg = new Map();
listen('fs-io', e => {
  for (const d of e.payload || []) { const a = ioAvg.get(d.drive) || []; a.push(d); if (a.length > 3) a.shift(); ioAvg.set(d.drive, a); }
  const busy = 1024 * 1024, rows = [];
  for (const [drive, a] of ioAvg) {
    const m = k => a.reduce((s, x) => s + (x[k] || 0), 0) / a.length, w = m('rate'), r = m('read'), f = m('freed');
    if (w > busy || r > busy || f > busy) rows.push(`<div class="tio"><b>${esc(drive)}</b>${w > busy ? `<span class="w">writing ${fmt(w)}/s</span>` : ''}${r > busy ? `<span>reading ${fmt(r)}/s</span>` : ''}${f > busy ? `<span>freeing ${fmt(f)}/s</span>` : ''}</div>`);
  }
  $('tdisk').innerHTML = rows.length ? `<div class="sv-lbl">DRIVES AT WORK</div>${rows.join('')}` : '';
});

// ---------------------------------------------------------------- open now
// every window open on the PC, as a tile: its app's icon, its title, a count when it has news (WhatsApp's
// unread messages), a glow on the one in front. Click: to the front (on its own screen); middle-click: close.
let wins = [];
const winIcon = new Map();                       // program path or shell:AppsFolder\<id> -> PNG ('' = none)
const winKey = w => w.aumid ? 'shell:AppsFolder\\' + w.aumid : w.exe;
const unread = w => { const m = /^\((\d{1,4})\+?\)|\((\d{1,4})\+?\)\s*$/.exec(w.title); return m ? +(m[1] || m[2]) : 0; };
function renderOpen() {
  if (focus) return;
  $('fH').textContent = 'OPEN NOW';
  $('fmeta').textContent = wins.length ? `${wins.length} window${wins.length === 1 ? '' : 's'} · click to bring one up · middle-click to close` : '';
  const icon = w => { const u = (w.app_id && iconRaw.get(w.app_id)) || winIcon.get(winKey(w)); return u ? `<img src="${u}" alt="">` : `<span class="badge">${esc(initials(w.name || '?'))}</span>`; };
  $('fbody').innerHTML = wins.length ? `<div class="wgrid">${wins.map((w, i) => {
    const n = unread(w);
    return `<button type="button" class="wtile${w.active ? ' front' : ''}${w.flashing ? ' flash' : ''}${w.minimized ? ' min' : ''}" data-w="${i}" title="${esc(w.title)}">${icon(w)}<span class="wt"><b dir="auto">${esc(w.folder ? w.folder.split('\\').filter(Boolean).pop() || w.folder : w.title)}</b><small dir="auto">${esc(w.folder ? 'Folder · ' + w.folder : w.name)}${w.minimized ? ' · minimised' : ''}</small></span>${n ? `<i class="wn">${n > 99 ? '99+' : n}</i>` : w.flashing ? '<i class="wn dot"></i>' : ''}</button>`;
  }).join('')}</div>` : '<div class="cempty">No windows open.</div>';
  // icons: the Start menu's, else the program's own
  const ids = [...new Set(wins.filter(w => w.app_id && !iconRaw.has(w.app_id)).map(w => w.app_id))];
  if (ids.length) { ids.forEach(id => iconRaw.set(id, '')); invoke('app_icons', { ids }).then(got => { ids.forEach(id => iconRaw.set(id, got[id] || '')); renderOpen(); }).catch(() => {}); }
  const keys = [...new Set(wins.filter(w => !(w.app_id && iconRaw.get(w.app_id))).map(winKey))].filter(k => k && !winIcon.has(k));
  if (keys.length) { keys.forEach(k => winIcon.set(k, '')); invoke('taskbar_icons', { keys }).then(m => { for (const k in m) winIcon.set(k, m[k]); renderOpen(); }).catch(() => {}); }
}
listen('taskbar', e => { wins = e.payload || []; renderOpen(); });
invoke('taskbar_list').then(l => { wins = l || []; renderOpen(); }).catch(() => {});
$('fbody').addEventListener('click', e => { if (focus) return; const t = e.target.closest('[data-w]'); if (t) invoke('taskbar_activate', { hwnd: wins[+t.dataset.w].hwnd, toggle: false }).catch(() => {}); });
$('fbody').addEventListener('mousedown', e => { if (e.button === 1 && e.target.closest('[data-w]')) e.preventDefault(); });
$('fbody').addEventListener('auxclick', e => { if (focus || e.button !== 1) return; const t = e.target.closest('[data-w]'); if (t) invoke('taskbar_close', { hwnd: wins[+t.dataset.w].hwnd }).catch(() => {}); });

// ---------------------------------------------------------------- all apps
// every app on the PC, A to Z, in one long list to scroll through (or narrow down by typing); the ones
// pinned in Orbis first. Click: open it; right-click: pin it or take the pin off.
let appList = [], allApps = [];
const iconRaw = new Map();
const initials = name => (name.replace(/[^\p{L}\p{N} ]/gu, ' ').trim().split(/\s+/).slice(0, 2).map(w => [...w][0]).join('') || '?').toUpperCase();
const appIcon = a => { const u = iconRaw.get(a.id); return u ? `<img src="${u}" alt="" loading="lazy">` : `<span class="badge">${esc(initials(a.name))}</span>`; };
async function loadApps() {
  try { allApps = await invoke('apps_all'); } catch { return; }
  appList = allApps;   // (kept in place: the list keeps where it was scrolled to)
  renderAll(true);
  // icons, a batch at a time (the list can be hundreds long)
  const want = allApps.map(a => a.id).filter(id => !iconRaw.has(id));
  for (let i = 0; i < want.length; i += 80) {
    const ids = want.slice(i, i + 80);
    try { const got = await invoke('app_icons', { ids }); ids.forEach(id => iconRaw.set(id, got[id] || '')); } catch { return; }
    renderAll(true);
  }
}
function renderAll(keepScroll) {
  const q = $('afind').value.trim().toLowerCase(), el = $('alist'), top = el.scrollTop;
  const list = q ? allApps.filter(a => a.name.toLowerCase().includes(q)) : allApps;
  $('acount').textContent = q ? `${list.length} of ${allApps.length}` : `${allApps.length}`;
  const row = a => `<button type="button" class="arow" data-app="${allApps.indexOf(a)}" title="${esc(a.name)}">${appIcon(a)}<span dir="auto">${esc(a.name)}</span>${a.pinned ? '<i class="apin" title="Pinned"></i>' : ''}</button>`;
  const pins = q ? [] : allApps.filter(a => a.pinned);
  let html = pins.length ? `<h3>PINNED</h3>${pins.map(row).join('')}` : '', letter = '';
  for (const a of list) {
    const c = (a.name[0] || '#').toUpperCase(), L = /[A-Z]/.test(c) ? c : '#';
    if (L !== letter) { letter = L; html += `<h3 data-l="${L}">${L}</h3>`; }
    html += row(a);
  }
  el.innerHTML = html || '<p class="cempty">No app by that name.</p>';
  if (keepScroll) el.scrollTop = top;
}
$('afind').addEventListener('input', () => { renderAll(); $('alist').scrollTop = 0; });
$('afind').addEventListener('keydown', e => {
  if (e.key === 'Escape') { $('afind').value = ''; renderAll(); }
  if (e.key === 'Enter') { const b = $('alist').querySelector('[data-app]'); if (b) b.click(); }
});
$('alist').addEventListener('click', async e => {
  const t = e.target.closest('[data-app]'); if (!t) return;
  const a = allApps[+t.dataset.app];
  t.classList.add('go'); setTimeout(() => t.classList.remove('go'), 600);
  try { await invoke('launch_app', { id: a.id, name: a.name }); } catch { /* not found */ }
});
const appsChanged = () => { window.__TAURI__.event.emit('apps-changed').catch(() => {}); };
$('alist').addEventListener('contextmenu', async e => {
  e.preventDefault();
  const t = e.target.closest('[data-app]'); if (!t) return;
  const a = allApps[+t.dataset.app];
  try { await invoke('pin_app', { id: a.id, on: !a.pinned }); } catch { return; }
  a.pinned = !a.pinned; renderAll(true); appsChanged();
});
addEventListener('contextmenu', e => e.preventDefault());

// ---------------------------------------------------------------- now playing
// what Windows says is playing (Spotify, a YouTube tab, Media Player...): its picture, title and artist, and
// previous / play-pause / next. Nothing playing: a quiet card.
let np = null, npArtFor = '', npArt = '';
const MSVG = {
  prev: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5v14M19 5.5v13L9.5 12z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>',
  next: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17 5v14M5 5.5v13l9.5-6.5z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>',
  play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l10.5-6.5z" fill="currentColor"/></svg>',
  pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7.5 5.5h3v13h-3zM13.5 5.5h3v13h-3z" fill="currentColor"/></svg>',
  note: '<svg viewBox="0 0 48 48" aria-hidden="true"><path d="M18 34V10l20-4v24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linejoin="round"/><circle cx="13" cy="34" r="5" fill="none" stroke="currentColor" stroke-width="2.4"/><circle cx="33" cy="30" r="5" fill="none" stroke="currentColor" stroke-width="2.4"/></svg>',
};
// a video's smaller thumbnails come padded with black bars above and below (a wide picture in a 4:3 frame):
// cut them off, so the picture is only the picture
function trimBars(src) {
  if (!src) return Promise.resolve('');
  return new Promise(res => {
    const im = new Image();
    im.onload = () => {
      const w = im.naturalWidth, h = im.naturalHeight, c = document.createElement('canvas'); c.width = w; c.height = h;
      const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(im, 0, 0);
      const px = g.getImageData(0, 0, w, h).data;
      const dark = y => { let s = 0; for (let x = 0; x < w; x += 4) { const i = (y * w + x) * 4; s += px[i] + px[i + 1] + px[i + 2]; } return s / (Math.ceil(w / 4) * 3) < 14; };
      let top = 0, bot = h - 1;
      while (top < h * .2 && dark(top)) top++;
      while (bot > h * .8 && dark(bot)) bot--;
      if (top < 3 && h - 1 - bot < 3) { res(src); return; }
      const out = document.createElement('canvas'); out.width = w; out.height = bot - top + 1;
      out.getContext('2d').drawImage(im, 0, top, w, out.height, 0, 0, w, out.height);
      res(out.toDataURL('image/jpeg', .92));
    };
    im.onerror = () => res(src); im.src = src;
  });
}
async function tickMusic() {
  if (saverOn) return;
  let r = null; try { r = await invoke('now_playing'); } catch { /* none */ }
  const on = r && r.title, sig = on ? r.title + '|' + r.artist + '|' + r.app : '';
  if (sig !== npArtFor) { npArtFor = sig; npArt = ''; if (on) invoke('now_playing_art').then(trimBars).then(a => { if (npArtFor === sig) { npArt = a || ''; renderMusic(); } }).catch(() => {}); }
  np = on ? r : null; renderMusic();
}
// drawn again only when the track, its picture or play/pause changes (the visualizer's canvas lives in it)
let musicSig = '';
function renderMusic() {
  const el = $('mbody');
  const sig = np ? [np.title, np.artist, np.app, np.playing, npArt.length, settings.viz].join('|') : '';
  if (sig === musicSig && el.firstChild) return;
  musicSig = sig;
  if (!np) { el.innerHTML = `<div class="mnone">${MSVG.note}<span>Nothing playing</span><small>Spotify, a YouTube tab or any player shows here</small></div>`; vizCard(); return; }
  // a small picture (a browser hands Windows a small copy) is shown at its own size, sharp, over a blurred
  // enlarged copy of itself, rather than stretched and soft
  const line = settings.viz === 'line';
  el.innerHTML = `<div class="mart${line ? ' line' : ''}"><canvas class="mviz" id="mviz" aria-hidden="true"></canvas><div class="mcirc" id="mcirc">${npArt ? `<img src="${npArt}" alt="">` : MSVG.note}</div></div>
    <div class="mtxt"><b dir="auto">${esc(np.title)}</b><span dir="auto">${esc(np.artist || '')}</span><small>${esc(np.app || '')}${np.playing ? '' : ' · paused'}</small></div>
    <div class="mkeys"><button type="button" data-mk="prev" aria-label="Previous">${MSVG.prev}</button><button type="button" class="mpp" data-mk="toggle" aria-label="${np.playing ? 'Pause' : 'Play'}">${np.playing ? MSVG.pause : MSVG.play}</button><button type="button" data-mk="next" aria-label="Next">${MSVG.next}</button></div>`;
  vizCard();
}
// ---- the visualizer on the card: the screen saver's own - its ring around the track's picture (or its line,
// when the setting says LINE). Listening runs only while something plays and this card is on screen (asked
// again every 4 s, so a closed window can't leave it on).
let mvOn = false, mvAsk = 0, mvRun = false;
function vizCard() {
  const want = !!(np && np.playing) && !saverOn && !document.hidden;
  if (want !== mvOn) {
    mvOn = want;
    clearInterval(mvAsk);
    if (want) { const ask = () => invoke('audio_card', { on: true }).catch(() => {}); ask(); mvAsk = setInterval(ask, 4000); }
    else invoke('audio_card', { on: false }).catch(() => {});
  }
  if (np && !saverOn && !mvRun) { mvRun = true; vizLast = 0; requestAnimationFrame(drawCard); }
}
document.addEventListener('visibilitychange', vizCard);
function drawCard(now) {
  const c = $('mviz');
  if (!c || !np || saverOn || document.hidden) { mvRun = false; return; }
  requestAnimationFrame(drawCard);
  if (!mvOn) vizT.fill(0);                                     // paused: it settles into the calm breath
  const quiet = vizStep(now), tt = now / 1000;
  const W = c.clientWidth, H = c.clientHeight, dpr = Math.min(2, devicePixelRatio || 1);
  if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); }
  const g = c.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
  if (settings.viz === 'line') { drawCardLine(g, W, H, tt, quiet); return; }
  const R = Math.min(W, H) * .27;
  drawRing(g, W / 2, H / 2, R, tt, quiet);
  const art = $('mcirc');
  if (art) { const d = Math.round(R * 2 * .74); if (art.style.width !== d + 'px') { art.style.width = art.style.height = d + 'px'; } }
}
// the line, across the picture's foot
function drawCardLine(g, W, H, tt, quiet) {
  const x0 = W * .04, x1 = W * .96, cy = H * .86, A = H * .14, n = 64, acc = skyRgb(sky.acc), pts = [];
  for (let i = 0; i <= n; i++) {
    const f = i / n * 47, k = Math.floor(f), b = vizV[Math.min(47, k + 1)];
    const v = quiet ? .015 * (1 + Math.sin(tt * 1.2 + i * .25)) : Math.pow(vizV[k] + (b - vizV[k]) * (f - k), 2);
    const ends = Math.min(1, i / (n * .08), (n - i) / (n * .08));
    pts.push([x0 + (x1 - x0) * i / n, cy - v * A * ends]);
  }
  g.beginPath(); g.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < n; i++) g.quadraticCurveTo(pts[i][0], pts[i][1], (pts[i][0] + pts[i + 1][0]) / 2, (pts[i][1] + pts[i + 1][1]) / 2);
  g.lineTo(pts[n][0], pts[n][1]);
  const fade = g.createLinearGradient(x0, 0, x1, 0);
  fade.addColorStop(0, `rgba(${acc},0)`); fade.addColorStop(.25, `rgba(${acc},.9)`); fade.addColorStop(.75, `rgba(${acc},.9)`); fade.addColorStop(1, `rgba(${acc},0)`);
  g.strokeStyle = fade; g.lineWidth = 1.5; g.shadowColor = `rgba(${acc},.6)`; g.shadowBlur = 6; g.stroke(); g.shadowBlur = 0;
}
$('mbody').addEventListener('click', e => {
  const b = e.target.closest('[data-mk]'); if (!b) return;
  invoke('media_key', { key: b.dataset.mk }).then(() => setTimeout(tickMusic, 350)).catch(() => {});
  if (np && b.dataset.mk === 'toggle') { np.playing = !np.playing; renderMusic(); }
});
setInterval(tickMusic, 2500);

// ---------------------------------------------------------------- the volume, next to Now playing
// The default output's volume: a slider, the speaker to mute, the wheel over it too. Asked again every few
// seconds (the keyboard's volume keys change it as well); while dragging, one call at a time, the newest last.
const volSvg = (level, muted) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 9.5h3.6l4.4-4v13l-4.4-4H3.5z" fill="currentColor"/>${muted
  ? '<path d="M15.5 9.5l5 5M20.5 9.5l-5 5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>'
  : (level > 0 ? '<path d="M15 9.3a4 4 0 0 1 0 5.4" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>' : '')
    + (level > 50 ? '<path d="M17.8 6.6a7.8 7.8 0 0 1 0 10.8" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>' : '')}</svg>`;
let vol = null, volDrag = false, volBusy = false, volWant = null;
function renderVol() {
  const el = $('mvol');
  if (!vol) { el.hidden = true; return; }
  el.hidden = false;
  if (!el.firstChild) el.innerHTML = `<button type="button" class="mvmute" id="mvmute"></button><input type="range" class="qrange" id="mvr" min="0" max="100" step="1" aria-label="Volume"><b class="mvn" id="mvn"></b>`;
  const r = $('mvr'), b = $('mvmute'), level = volDrag ? +r.value : vol.level;
  b.innerHTML = volSvg(level, vol.muted); b.title = vol.muted ? 'Unmute' : 'Mute'; b.setAttribute('aria-label', b.title);
  if (!volDrag) r.value = vol.level;
  r.style.setProperty('--v', level + '%');
  el.classList.toggle('muted', vol.muted);
  $('mvn').textContent = vol.muted ? 'MUTED' : level + '%';
}
async function tickVol() {
  if (saverOn || volDrag || volBusy) return;
  try { vol = await invoke('volume_get'); } catch { vol = null; }
  renderVol();
}
async function sendVol(v) {
  volWant = v; if (volBusy) return;
  volBusy = true;
  while (volWant !== null) { const x = volWant; volWant = null; try { vol = (await invoke('volume_set', { level: x })) || vol; } catch { /* the device went away */ } }
  volBusy = false; renderVol();
}
$('mvol').addEventListener('input', e => {
  if (e.target.id !== 'mvr' || !vol) return;
  volDrag = true; vol.level = +e.target.value; vol.muted = false; renderVol(); sendVol(vol.level);
});
$('mvol').addEventListener('change', e => { if (e.target.id === 'mvr') { volDrag = false; renderVol(); } });
$('mvol').addEventListener('click', async e => {
  if (!e.target.closest('#mvmute') || !vol) return;
  try { vol = (await invoke('volume_set', { muted: !vol.muted })) || vol; } catch { /* the device went away */ }
  renderVol();
});
$('mvol').addEventListener('wheel', e => {
  if (!vol) return; e.preventDefault();
  vol.level = Math.max(0, Math.min(100, vol.level + (e.deltaY < 0 ? 2 : -2))); vol.muted = false; renderVol(); sendVol(vol.level);
}, { passive: false });
tickVol(); setInterval(tickVol, 2500);

// ---------------------------------------------------------------- the status at the top right, and quick settings
// The connection Windows uses for the internet (Wi-Fi with its name and signal, Ethernet, mobile data) and the
// battery; a click opens the details, the screens' brightness and airplane mode.
const QI = {
  lan: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="5" rx="1" fill="none" stroke="currentColor" stroke-width="1.6"/><rect x="3" y="16" width="6" height="5" rx="1" fill="none" stroke="currentColor" stroke-width="1.6"/><rect x="15" y="16" width="6" height="5" rx="1" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M12 8v4M6 16v-4h12v4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>',
  other: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M3.5 12h17M12 3.5c2.6 2.4 3.8 5.2 3.8 8.5s-1.2 6.1-3.8 8.5c-2.6-2.4-3.8-5.2-3.8-8.5S9.4 5.9 12 3.5z" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>',
  none: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.6 9.2a13.3 13.3 0 0 1 18.8 0M5.6 12.2a9 9 0 0 1 12.8 0M8.6 15.2a4.8 4.8 0 0 1 6.8 0" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" opacity=".35"/><circle cx="12" cy="18.5" r="1.4" fill="currentColor" opacity=".35"/><path d="M4 4l16 16" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  air: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 16v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5z" fill="currentColor"/></svg>',
  sun: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.6 1.6M17.1 17.1l1.6 1.6M5.3 18.7l1.6-1.6M17.1 6.9l1.6-1.6" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>',
};
function netSvg(n) {
  if (n.kind === 'wifi') {
    const b = n.bars == null ? 5 : n.bars, arc = (d, on) => `<path d="${d}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" opacity="${on ? 1 : .28}"/>`;
    return `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="18.5" r="1.4" fill="currentColor"/>${arc('M8.6 15.2a4.8 4.8 0 0 1 6.8 0', b >= 2)}${arc('M5.6 12.2a9 9 0 0 1 12.8 0', b >= 3)}${arc('M2.6 9.2a13.3 13.3 0 0 1 18.8 0', b >= 4)}</svg>`;
  }
  if (n.kind === 'mobile') {
    const b = n.bars == null ? 4 : n.bars;
    return `<svg viewBox="0 0 24 24" aria-hidden="true">${[0, 1, 2, 3].map(i => `<rect x="${4 + i * 4.5}" y="${16 - i * 3.5}" width="3" height="${4 + i * 3.5}" rx=".8" fill="currentColor" opacity="${b > i ? 1 : .28}"/>`).join('')}</svg>`;
  }
  return QI[n.kind] || QI.none;
}
function batSvg(b) {
  const w = Math.max(1.5, 13 * b.pct / 100);
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="7" width="17" height="10" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M21.2 10.5v3" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><rect x="4.5" y="9" width="${w.toFixed(1)}" height="6" rx="1.2" fill="currentColor" opacity="${b.charging ? .4 : .9}"/>${b.charging ? '<path d="M12.2 7.4l-3.4 5.2h2.7l-.9 4 3.9-5.6h-2.8z" fill="var(--lit)"/>' : ''}</svg>`;
}
const hmLeft = m => m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
const netName = n => n.kind === 'wifi' ? (n.name || 'Wi-Fi') : n.kind === 'lan' ? 'Ethernet' : n.kind === 'mobile' ? (n.name || 'Mobile data') : n.kind === 'other' ? (n.name || 'Connected') : 'Offline';
function batWords(b) {
  const s = b.plugged ? (b.charging ? 'Charging' : b.pct >= 99 ? 'Plugged in · full' : 'Plugged in, not charging') : 'On battery' + (b.left != null ? ` · about ${hmLeft(b.left)} left` : '');
  return s + (b.saver ? ' · battery saver on' : '');
}
let qs = null, qsSig = '', qsOpen = false, bright = null, airBusy = false, airErr = '';
async function tickQuick() {
  if (saverOn) return;
  try { qs = await invoke('quick_status'); } catch { return; }
  renderQs();
  if (qsOpen) { renderQInfo(); renderAir(); }
}
function renderQs() {
  const b = $('qs'), n = qs.net, bat = qs.battery;
  const sig = JSON.stringify(qs);
  b.hidden = false;
  if (sig === qsSig) return;
  qsSig = sig;
  const low = bat && !bat.plugged && bat.pct <= 15;
  b.innerHTML = (qs.airplane ? `<span class="qi qon">${QI.air}</span>` : '')
    + `<span class="qi${n.internet ? '' : ' qwarn'}">${netSvg(n)}<em>${esc(netName(n))}</em></span>`
    + (bat ? `<span class="qi${low ? ' qwarn' : ''}">${batSvg(bat)}<em>${bat.pct}%</em></span>` : '');
  b.title = [netName(n) + (n.internet ? '' : ' · no internet'), bat ? `${bat.pct}% · ${batWords(bat)}` : '', qs.airplane ? 'Airplane mode on' : ''].filter(Boolean).join('\n');
  b.setAttribute('aria-label', 'Quick settings: ' + b.title.replace(/\n/g, ', '));
}
function renderQInfo() {
  const n = qs.net, bat = qs.battery;
  const nTitle = n.kind === 'wifi' ? `Wi-Fi · ${n.name || 'connected'}` : n.kind === 'lan' ? 'Ethernet' + (n.name ? ' · ' + n.name : '') : n.kind === 'mobile' ? 'Mobile data' + (n.name ? ' · ' + n.name : '') : n.kind === 'other' ? (n.name || 'Connected') : 'Not connected';
  const nSub = n.kind === 'none' ? (qs.airplane ? 'Airplane mode is on' : 'No connection to the internet') : (n.internet ? 'Connected to the internet' : 'Connected, but no internet') + (n.bars != null ? ` · signal ${n.bars} of 5` : '');
  $('qinfo').innerHTML = `<div class="qrow${n.internet ? '' : ' qwarn'}"><i>${netSvg(n)}</i><div><b dir="auto">${esc(nTitle)}</b><small>${esc(nSub)}</small></div></div>`
    + (bat ? `<div class="qrow${!bat.plugged && bat.pct <= 15 ? ' qwarn' : ''}"><i>${batSvg(bat)}</i><div><b>Battery · ${bat.pct}%</b><small>${esc(batWords(bat))}</small></div></div>` : '');
}
function renderAir() {
  const w = $('qairw');
  if (!qs || qs.airplane == null) { w.innerHTML = ''; return; }
  const on = qs.airplane, sub = airBusy ? (on ? 'Turning off…' : 'Turning on…') : airErr || (on ? 'On · Wi-Fi, Bluetooth and mobile data are off' : 'Off');
  w.innerHTML = `<button type="button" class="qair${on ? ' on' : ''}${airBusy ? ' busy' : ''}" id="qair" role="switch" aria-checked="${on}"><i>${QI.air}</i><span><b>Airplane mode</b><small>${esc(sub)}</small></span><em class="qsw" aria-hidden="true"></em></button>`;
}
function renderBright() {
  const el = $('qbright');
  if (bright === null) { el.innerHTML = '<p class="qnote">Checking the screens…</p>'; return; }
  if (!bright.length) { el.innerHTML = '<p class="qnote">No screen here takes its brightness from Orbis.</p>'; return; }
  el.innerHTML = bright.map(s => `<div class="qbr" data-id="${esc(s.id)}"><span>${esc(s.name)}</span><i>${QI.sun}</i><input type="range" class="qrange" min="0" max="100" step="1" value="${s.level}" style="--v:${s.level}%" aria-label="Brightness of ${esc(s.name)}"><b>${s.level}%</b></div>`).join('');
}
function setQs(on) {
  qsOpen = on;
  $('qs').setAttribute('aria-expanded', String(on));
  $('qpanel').hidden = !on;
  if (!on) return;
  airErr = ''; bright = null; renderBright();
  if (qs) { renderQInfo(); renderAir(); }
  tickQuick();
  invoke('brightness_get').then(v => { bright = v || []; }).catch(() => { bright = []; }).then(() => { if (qsOpen) renderBright(); });
}
$('qs').addEventListener('click', () => setQs(!qsOpen));
addEventListener('mousedown', e => { if (qsOpen && !e.target.closest('#qpanel,#qs')) setQs(false); }, true);
addEventListener('keydown', e => { if (e.key === 'Escape' && qsOpen) { setQs(false); $('qs').focus(); } });
// brightness: while dragging, one call per screen at a time, the newest value last
const brWant = {}, brBusy = {};
async function sendBright(id, v) {
  brWant[id] = v; if (brBusy[id]) return;
  brBusy[id] = true;
  while (brWant[id] != null) { const x = brWant[id]; brWant[id] = null; try { await invoke('brightness_set', { id, level: x }); } catch { /* the monitor didn't take it */ } }
  brBusy[id] = false;
}
$('qpanel').addEventListener('input', e => {
  const r = e.target.closest('.qbr input'); if (!r) return;
  const row = r.closest('.qbr'); r.style.setProperty('--v', r.value + '%'); row.querySelector('b').textContent = r.value + '%';
  const s = (bright || []).find(x => x.id === row.dataset.id); if (s) s.level = +r.value;
  sendBright(row.dataset.id, +r.value);
});
$('qpanel').addEventListener('click', async e => {
  if (!e.target.closest('#qair') || airBusy || !qs) return;
  airBusy = true; airErr = ''; renderAir();
  const want = !qs.airplane;
  try { qs.airplane = await invoke('airplane_set', { on: want }); } catch (err) { airErr = String(err); }
  airBusy = false; renderAir(); $('qair') && $('qair').focus();
  setTimeout(tickQuick, 1500);
});
tickQuick(); setInterval(tickQuick, 10000);

// ---------------------------------------------------------------- network, the busiest programs, eject
let netHist = [];
async function tickNet() {
  if (saverOn) return;
  let n; try { n = await invoke('net_speed'); } catch { return; }
  netHist.push(n.down); if (netHist.length > 40) netHist.shift();
  const max = Math.max(1, ...netHist), bars = netHist.map(v => `<i style="height:${Math.max(4, v / max * 100).toFixed(0)}%"></i>`).join('');
  $('hnet').innerHTML = `<div class="sv-lbl">NETWORK</div><div class="hn"><span><em>↓</em><b>${fmt(Math.round(n.down))}/s</b></span><span><em>↑</em><b>${fmt(Math.round(n.up))}/s</b></span></div><div class="hnb">${bars}</div>`;
}
setInterval(tickNet, 2000);
let procs = [], endAsk = '', endT = 0;
const progName = exe => { const s = exe.replace(/\.exe$/i, ''); return s.charAt(0).toUpperCase() + s.slice(1); };
async function tickProcs() {
  if (saverOn) return;
  try { procs = await invoke('top_procs'); } catch { return; }
  renderProcs();
}
function renderProcs() {
  const list = procs.slice().sort((a, b) => b.cpu - a.cpu || b.mem - a.mem).slice(0, 6);
  $('plist').innerHTML = list.map(p => `<li><span dir="auto" title="${esc(p.exe)}${p.n > 1 ? ` · ${p.n} processes` : ''}">${esc(progName(p.exe))}</span><em>${p.cpu >= 0.5 ? Math.round(p.cpu) + '%' : '—'}</em><em>${fmt(p.mem)}</em><button type="button" data-end="${esc(p.exe)}" class="${endAsk === p.exe ? 'ask' : ''}">${endAsk === p.exe ? 'SURE?' : 'END'}</button></li>`).join('');
}
$('plist').addEventListener('click', async e => {
  const b = e.target.closest('[data-end]'); if (!b) return;
  const exe = b.dataset.end;
  if (endAsk !== exe) { endAsk = exe; clearTimeout(endT); endT = setTimeout(() => { endAsk = ''; renderProcs(); }, 3000); renderProcs(); return; }   // a second click ends it
  endAsk = ''; clearTimeout(endT);
  try { await invoke('end_task', { exe }); b.textContent = 'ENDED'; } catch (err) { b.textContent = 'NO'; b.title = String(err); }
  setTimeout(tickProcs, 800);
});
setInterval(tickProcs, 3000);
async function tickEject() {
  let list = []; try { list = await invoke('drive_ejectable'); } catch { /* none */ }
  $('hejt').innerHTML = list.map(d => `<button type="button" data-ej="${esc(d)}" title="Eject ${esc(d)} so it can be unplugged">⏏ EJECT ${esc(d)}</button>`).join('');
}
$('hejt').addEventListener('click', async e => {
  const b = e.target.closest('[data-ej]'); if (!b) return;
  b.textContent = 'EJECTING…';
  try { await invoke('drive_eject', { drive: b.dataset.ej, force: false }); b.textContent = 'SAFE TO UNPLUG'; setTimeout(tickEject, 4000); }
  catch (err) { b.textContent = 'IN USE'; b.title = String(err); setTimeout(tickEject, 5000); }
});
setInterval(tickEject, 10000);
listen('drives-changed', () => setTimeout(tickEject, 1500));

// ---------------------------------------------------------------- what the main screen points at
const QL_IMG = 'jpg jpeg png gif webp bmp svg ico avif'.split(' '), QL_VID = 'mp4 webm mov m4v ogv'.split(' '), QL_AUD = 'mp3 wav ogg m4a flac aac opus'.split(' ');
const QL_OFFICE = 'docx xlsx xlsm pptx'.split(' ');
const NOT_TEXT = /^(exe|dll|msi|zip|rar|7z|iso|bin|dat|db|sys|lnk|doc|xls|ppt|psd|ai|mkv|avi|heic|tif|tiff|raw)$/;
async function showFocus(f) {
  focus = f; const my = ++focusSeq;
  if (!f) { renderOpen(); return; }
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
  if (typeof vizCard === 'function') vizCard();   // the card's visualizer rests while the screen saver has its own
  document.body.classList.toggle('saver', on); $('csaver').hidden = !(on || role === 'clock');
  tickClock(); tickStats();
  clearInterval(dayTimer);
  if (on) { renderDay(); dayTimer = setInterval(renderDay, 10000); vizLast = 0; vizKick(); }
}
// With two or more other screens the screen saver is shared out, as their panels are: the biggest shows your day,
// the next the music (full width, with a big clock while nothing plays), any more a clock and the PC's health.
// One other screen keeps both. A screen without the visualizer doesn't draw it.
const vizHere = () => role === 'all' || role === 'status';
let vizOn = false;
function vizKick() { if (saverOn && vizHere() && !vizOn) { vizOn = true; vizLast = 0; requestAnimationFrame(drawViz); } }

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
function drawLine(g, W, H, now, quiet, wide) {
  const portrait = H > W, x0 = portrait || wide ? W * .08 : W * .4, x1 = portrait || wide ? W * .92 : W * .95;
  const cy = portrait ? H * .3 : H * .5, A = portrait ? H * .1 : wide ? H * .2 : H * .14, n = 64, tt = now / 1000;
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
  drawTrack(g, (x0 + x1) / 2, cy + A + 28, (x1 - x0) * .8, H, wide);
}
// the track, one quiet line: title - artist (dimmer while paused)
function drawTrack(g, x, y, maxW, H, big) {
  if (!track || !track.title) return;
  const s = track.artist ? `${track.title} — ${track.artist}` : track.title;
  g.textAlign = 'center'; g.textBaseline = 'top';
  g.font = `300 ${Math.round(Math.min(big ? 30 : 20, H * (big ? .028 : .02)))}px "Bahnschrift Light", Bahnschrift, "Segoe UI", sans-serif`;
  g.fillStyle = `rgba(${skyRgb(sky.lit)},${track.playing ? .85 : .4})`;
  g.fillText(fitText(g, s, maxW), x, y);
}
function drawViz(now) {
  if (!saverOn || !vizHere()) { vizOn = false; return; }
  requestAnimationFrame(drawViz);
  if (now - trackAt > 3000) { trackAt = now; invoke('now_playing').then(r => { track = r; }).catch(() => { track = null; }); }
  // the music screen: a big clock instead, while nothing plays
  const wide = role === 'status', idle = wide && !(track && track.title && track.playing);
  if (document.body.classList.contains('vidle') !== idle) document.body.classList.toggle('vidle', idle);
  const cv = $('viz'), W = innerWidth, H = innerHeight, dpr = Math.min(2, devicePixelRatio || 1);
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
  const quiet = vizStep(now), tt = now / 1000;
  if (idle) return;
  if (settings.viz === 'line') { drawLine(g, W, H, now, quiet, wide); return; }
  const portrait = H > W, cx = portrait || wide ? W / 2 : W * .67, cy = portrait ? H * .34 : wide ? H * .45 : H / 2;
  const R = wide && !portrait ? Math.min(W * .2, H * .26) : Math.min(portrait ? W * .22 : W * .13, H * (portrait ? .16 : .19));
  drawRing(g, cx, cy, R, tt, quiet);
  if (wide) drawTrack(g, cx, cy + R * 1.55, W * .7, H, true);
}
// the bands' levels follow what was heard: rising fast, falling slowly. Returns whether it is quiet.
function vizStep(now) {
  const dt = vizLast ? Math.min(.1, (now - vizLast) / 1000) : .016; vizLast = now;
  let energy = 0;
  for (let i = 0; i < 48; i++) {
    const up = vizT[i] > vizV[i], rate = up ? 18 : 5;
    vizV[i] += (vizT[i] - vizV[i]) * Math.min(1, rate * dt); energy += vizV[i];
  }
  return energy / 48 < .03;
}
// the ring, around (cx, cy) with radius R: a core that swells with the bass, 96 bars around it, an inner wave
function drawRing(g, cx, cy, R, tt, quiet) {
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
  if (typeof vizKick === 'function') vizKick();   // screens came or went during the screen saver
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
listen('icons-ready', () => { iconRaw.clear(); loadApps(); renderOpen(); });
listen('apps-changed', () => loadApps());

// ---------------------------------------------------------------- this screen's bar
// With Orbis full screen on another screen, this screen has its own bar with the windows open on it, as
// Windows' taskbar does: the main screen works out the buttons and sends them, and this page sends the clicks
// back (the main screen does everything: bringing windows up, the menus' actions).
const myLabel = window.__TAURI__.webviewWindow.getCurrentWebviewWindow().label;
document.body.insertAdjacentHTML('beforeend', '<nav class="dock" id="dock" aria-label="Taskbar"></nav><div class="tbpop" id="tbpop" hidden></div><div class="tbmenu" id="tbmenu" role="menu" hidden></div>');
let half = { items: {} }, geoT = 0, popFor = null, popT = 0, hideT = 0;
let barsOn = false, barsHeard = false;   // the taskbar has windows of its own: this page shows no bar
const sendGeo = () => window.__TAURI__.event.emit('bar-geo', barsOn ? { label: myLabel, gone: true } : { label: myLabel, x: screenX, y: screenY, w: innerWidth, h: innerHeight }).catch(() => {});
const setBarsOn = on => { barsOn = !!on; document.body.classList.toggle('barson', barsOn); if (barsOn) { $('dock').innerHTML = ''; document.body.classList.remove('barhalf'); $('tbpop').hidden = true; $('tbmenu').hidden = true; } sendGeo(); };
listen('bars-on', e => { barsHeard = true; setBarsOn(e.payload); });
// at the start they are usually on their way: no bar of this page's own unless they still aren't up after a while
setBarsOn(true);
invoke('bars_on').then(on => { if (!on) setTimeout(() => { if (!barsHeard) invoke('bars_on').then(setBarsOn).catch(() => {}); }, 8000); }).catch(() => {});
const barDo = a => window.__TAURI__.event.emit('bar-do', a).catch(() => {});
listen('bar-ask', sendGeo);
addEventListener('resize', () => { clearTimeout(geoT); geoT = setTimeout(sendGeo, 300); });
setTimeout(sendGeo, 300);
listen('bar-half', e => {
  const b = barsOn ? null : ((e.payload || {}).bars || {})[myLabel], d = $('dock'), on = !!(b && b.html);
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

paintSky(); loadStatus(); loadApps(); tickClock(); tickStats(); refreshToday(); tickMusic(); tickNet(); tickProcs(); tickEject();
setInterval(tickClock, 1000);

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
setInterval(tickStats, 2000);
setInterval(refreshToday, 60 * 1000);
setInterval(() => { loadStatus(); loadApps(); }, 5 * 60 * 1000);
