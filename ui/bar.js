'use strict';
// Orbis's taskbar on one screen, in a window of its own that stays on top (bars.rs): the main page works out the
// buttons for the windows on this screen and sends them; this page shows them, the window list on hover and the
// right-click menu, and sends the clicks back (the main page brings windows up and runs the menus' actions).
// It slides away while a window covers it, leaving a glowing line, and comes back when the mouse touches that line
// or the screen's bottom edge. Its window is as wide as its icons (bars.rs centres it).
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const myLabel = window.__TAURI__.webviewWindow.getCurrentWebviewWindow().label;

function applyTheme(key) {
  const t = THEMES[key] || THEMES.ice, st = document.documentElement.style;
  for (const v of ['bg', 'bg2', 'acc', 'lit', 'ink', 'dim', 'panel', 'line', 'heat']) st.setProperty('--' + v, t[v]);
  document.documentElement.classList.toggle('light', !!t.light);
}
invoke('status').then(st => applyTheme(st.settings.theme)).catch(() => {});
listen('orbis-theme', e => applyTheme(e.payload));

// this bar's screen, in real pixels: the main page puts the windows on that screen here
let geo = null, slides = 0;
const sendGeo = async () => {
  if (!geo) {
    const seen = slides;
    try { geo = await invoke('bar_info'); } catch { geo = null; }
    if (!geo) { setTimeout(sendGeo, 300); return; }     // the bar isn't registered yet: again shortly
    // up or slid away as it was when asked - unless word of a slide came in meanwhile (that one is newer)
    if (seen === slides) document.body.classList.toggle('slid', !geo.up);
  }
  window.__TAURI__.event.emit('bar-geo', { label: myLabel, x: geo.x, y: geo.y, w: geo.w, h: geo.h, screen: true }).catch(() => {});
};
listen('bar-ask', sendGeo);
setTimeout(sendGeo, 150);
const barDo = a => window.__TAURI__.event.emit('bar-do', a).catch(() => {});

// sliding away (something covers this screen's foot) and back
listen('bar-slide', e => {
  const p = e.payload || {};
  if (p.label !== myLabel) return;                     // another screen's bar
  const up = !!p.up; slides++;
  document.body.classList.toggle('slid', !up);
  if (!up) { $('tbpop').hidden = true; $('tbmenu').hidden = true; popFor = null; tall(false); }
});

// the window fits the icons, with room at both ends for the base's fade and the icons' glow
let fitW = -1;
function fit() {
  const d = $('dock'), w = d.innerHTML ? d.scrollWidth + 48 : 0;
  if (w === fitW) return;
  fitW = w; invoke('bar_width', { w }).catch(() => {});
}
document.fonts.ready.then(fit);

// a menu or the window list needs room: the window grows upward while one is open
let isTall = false, tallT = 0;
async function tall(on) {
  clearTimeout(tallT);
  if (on) { if (!isTall) { isTall = true; await invoke('bar_tall', { on: true }).catch(() => {}); await new Promise(r => setTimeout(r, 30)); } return; }
  tallT = setTimeout(() => { if ($('tbpop').hidden && $('tbmenu').hidden && isTall) { isTall = false; invoke('bar_tall', { on: false }).catch(() => {}); } }, 120);
}

let half = { items: {} }, popFor = null, popT = 0, hideT = 0;
listen('bar-half', e => {
  const b = ((e.payload || {}).bars || {})[myLabel], on = !!(b && b.html);
  half = on ? b : { items: {} };
  $('dock').innerHTML = on ? b.html : '';
  requestAnimationFrame(fit);
  if (!on) { $('tbpop').hidden = true; $('tbmenu').hidden = true; popFor = null; tall(false); }
  else if (popFor) showPop(popFor);
});
const anchor = (el, box) => { const r = el.getBoundingClientRect(), w = box.offsetWidth; box.style.left = Math.max(8, Math.min(innerWidth - w - 8, r.left + r.width / 2 - w / 2)) + 'px'; box.style.bottom = (innerHeight - r.top + 8) + 'px'; };
const tbEl = key => $('dock').querySelector(`[data-tb="${CSS.escape(key)}"]`);
async function showPop(key) {
  const it = half.items[key], p = $('tbpop');
  if (!it || !tbEl(key) || !it.wins.length) { p.hidden = true; popFor = null; tall(false); return; }
  popFor = key;
  await tall(true);
  const el = tbEl(key); if (popFor !== key || !el) return;
  p.innerHTML = `<div class="tbph">${esc(it.name)}</div>` + it.wins.map(w => `<div class="tbpw${w.active ? ' front' : ''}${w.flashing ? ' flash' : ''}" data-hw="${w.hwnd}"><span dir="auto">${esc(w.title)}</span>${w.minimized ? '<small>minimised</small>' : ''}<button type="button" data-hwx="${w.hwnd}" aria-label="Close ${esc(w.title)}">×</button></div>`).join('');
  p.hidden = false; anchor(el, p);
}
$('dock').addEventListener('mouseover', e => {
  const b = e.target.closest('[data-tb]'); clearTimeout(hideT);
  if (!b || popFor === b.dataset.tb) return;
  clearTimeout(popT); popT = setTimeout(() => showPop(b.dataset.tb), $('tbpop').hidden ? 450 : 60);
});
const popLeave = () => { clearTimeout(popT); hideT = setTimeout(() => { $('tbpop').hidden = true; popFor = null; tall(false); }, 300); };
$('dock').addEventListener('mouseleave', popLeave);
$('tbpop').addEventListener('mouseenter', () => clearTimeout(hideT));
$('tbpop').addEventListener('mouseleave', popLeave);
$('tbpop').addEventListener('click', e => {
  const x = e.target.closest('[data-hwx]'); if (x) { barDo({ act: 'close', hwnd: +x.dataset.hwx }); return; }
  const r = e.target.closest('[data-hw]'); if (r) { barDo({ act: 'win', hwnd: +r.dataset.hw }); $('tbpop').hidden = true; popFor = null; tall(false); }
});
$('dock').addEventListener('mousedown', e => { if (e.button === 1) e.preventDefault(); });
$('dock').addEventListener('auxclick', e => { const b = e.target.closest('[data-tb]'); if (b && e.button === 1) barDo({ act: 'click', key: b.dataset.tb, button: 1 }); });
$('dock').addEventListener('click', e => { const b = e.target.closest('[data-tb]'); if (b) barDo({ act: 'click', key: b.dataset.tb, shift: e.shiftKey }); });

// the right-click menu: the app's recent files at the top (fetched here), then the main page's actions for it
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
const closeMenu = () => { $('tbmenu').hidden = true; tall(false); };
$('dock').addEventListener('contextmenu', async e => {
  e.preventDefault();
  const b = e.target.closest('[data-tb]'), it = b && half.items[b.dataset.tb]; if (!it) return;
  const m = $('tbmenu'), key = b.dataset.tb;
  $('tbpop').hidden = true; popFor = null; menuJumps = [];
  await tall(true);
  m.dataset.key = key; m.innerHTML = menuHtml(it.menu, []); m.hidden = false; anchor(b, m);
  const j = await jumpsFor(it.jump);
  if (m.hidden || m.dataset.key !== key || !j.length) return;
  menuJumps = j; m.innerHTML = menuHtml(it.menu, j); anchor(b, m); menuIcons(m);
});
addEventListener('contextmenu', e => e.preventDefault());
$('dock').addEventListener('mouseover', e => { const b = e.target.closest('[data-tb]'), it = b && half.items[b.dataset.tb]; if (it) jumpsFor(it.jump); });
$('tbmenu').addEventListener('click', e => {
  const m = $('tbmenu'), j = e.target.closest('[data-tj]');
  if (j) { const x = menuJumps[+j.dataset.tj]; closeMenu(); if (x) invoke('jump_open', { path: x.path, args: x.args }).catch(() => {}); return; }
  const b = e.target.closest('[data-tm]'); if (!b) return;
  closeMenu(); barDo({ act: 'menu', key: m.dataset.key, k: b.dataset.tm });
});
addEventListener('keydown', e => { if (e.key === 'Escape' && !$('tbmenu').hidden) closeMenu(); });
addEventListener('blur', closeMenu);
// a press above the bar (the room a menu needed) closes it
addEventListener('mousedown', e => { if (!e.target.closest('#tbmenu') && !$('tbmenu').hidden) closeMenu(); if (!e.target.closest('#tbpop,#dock')) { $('tbpop').hidden = true; popFor = null; tall(false); } }, true);
