'use strict';
// Orbis's on-screen keyboard. The window never takes the focus (keyboard.rs), so nothing here ever holds the focus
// either: keys answer on the press, by finger, pen or mouse, several at once, and repeat while held. English and
// Arabic; the choice is remembered. Nothing typed is kept.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function applyTheme(key) {
  const t = THEMES[key] || THEMES.ice, st = document.documentElement.style;
  for (const v of ['bg', 'bg2', 'acc', 'lit', 'ink', 'dim', 'line', 'heat']) st.setProperty('--' + v, t[v]);
}
invoke('status').then(st => applyTheme(st.settings.theme)).catch(() => {});
listen('orbis-theme', e => applyTheme(e.payload));

// [the key's US letter (what Ctrl+ uses), plain, shifted], row by row
const pairs = s => s.split(' ').map(p => [...p]);
const EN = [pairs('`~ 1! 2@ 3# 4$ 5% 6^ 7& 8* 9( 0) -_ =+'), pairs('qQ wW eE rR tT yY uU iI oO pP [{ ]} \\|'), pairs("aA sS dD fF gG hH jJ kK lL ;: '\""), pairs('zZ xX cC vV bB nN mM ,< .> /?')];
const AR = [
  ['ذ ّ', '1 !', '2 @', '3 #', '4 $', '5 %', '6 ^', '7 &', '8 *', '9 )', '0 (', '- _', '= +'],
  ['ض َ', 'ص ً', 'ث ُ', 'ق ٌ', 'ف لإ', 'غ إ', 'ع ‘', 'ه ÷', 'خ ×', 'ح ؛', 'ج <', 'د >', '\\ |'],
  ['ش ِ', 'س ٍ', 'ي ]', 'ب [', 'ل لأ', 'ا أ', 'ت ـ', 'ن ،', 'م /', 'ك :', 'ط "'],
  ['ئ ~', 'ء ْ', 'ؤ }', 'ر {', 'لا لآ', 'ى آ', 'ة ’', 'و ,', 'ز .', 'ظ ؟'],
].map(r => r.map(k => k.split(' ')));

const ICON = {
  back: '<path d="M9 6h11a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H9l-6-6zM12 10l4 4M16 10l-4 4"/>',
  enter: '<path d="M20 6v6a2 2 0 0 1-2 2H5M9 10l-4 4 4 4"/>',
  shift: '<path d="M12 4 4 12h4v7h8v-7h4z"/>',
  left: '<path d="M15 6l-6 6 6 6"/>', right: '<path d="M9 6l6 6-6 6"/>', up: '<path d="M6 15l6-6 6 6"/>', down: '<path d="M6 9l6 6 6-6"/>',
};
const svg = k => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICON[k]}</svg>`;
const VK = { back: 8, tab: 9, enter: 13, esc: 27, left: 37, up: 38, right: 39, down: 40 };

const S = { lang: 'en', shift: false, caps: false, ctrl: false };
try { S.lang = localStorage.getItem('orbisKeyboardLang') === 'ar' ? 'ar' : 'en'; } catch { /* stays English */ }

const keyHtml = (i, j, lower, upper) => {
  const showUp = S.lang === 'en' && /[a-z]/.test(lower) ? (S.shift !== S.caps) : S.shift;
  const face = showUp ? upper : lower, other = showUp ? lower : upper;
  const hint = S.lang === 'en' && /[a-z]/.test(lower) ? '' : `<small>${esc(other)}</small>`;
  return `<button type="button" class="k" tabindex="-1" data-t="${i},${j}" aria-label="${esc(face)}">${esc(face)}${hint}</button>`;
};
const fn = (id, face, cls = '', label = id) => `<button type="button" class="k fn ${cls}" tabindex="-1" data-f="${id}" aria-label="${label}">${face}</button>`;
function draw() {
  const L = S.lang === 'ar' ? AR : EN;
  const row = i => L[i].map((p, j) => keyHtml(i, j, p[0], p[1])).join('');
  document.body.classList.toggle('ar', S.lang === 'ar');
  $('krows').innerHTML = [
    `<div class="krow">${row(0)}${fn('back', svg('back'), 'w2', 'Backspace')}</div>`,
    `<div class="krow">${fn('tab', 'TAB', 'w15', 'Tab')}${row(1)}</div>`,
    `<div class="krow">${fn('caps', 'CAPS', `w175${S.caps ? ' on' : ''}`, 'Caps lock')}${row(2)}${fn('enter', svg('enter'), 'w225 go', 'Enter')}</div>`,
    `<div class="krow">${fn('shift', svg('shift'), `w225${S.shift ? ' on' : ''}`, 'Shift')}${row(3)}${fn('shift', svg('shift'), `w225${S.shift ? ' on' : ''}`, 'Shift')}</div>`,
    `<div class="krow">${fn('ctrl', 'CTRL', `w125${S.ctrl ? ' on' : ''}`, 'Control')}${fn('esc', 'ESC', '', 'Escape')}${fn('lang', S.lang === 'ar' ? 'EN' : 'عربي', 'w125', S.lang === 'ar' ? 'Switch to English' : 'Switch to Arabic')}<button type="button" class="k space w6" tabindex="-1" data-f="space" aria-label="Space">${S.lang === 'ar' ? 'مسافة' : 'SPACE'}</button>${fn('left', svg('left'), '', 'Left')}${fn('up', svg('up'), '', 'Up')}${fn('down', svg('down'), '', 'Down')}${fn('right', svg('right'), '', 'Right')}</div>`,
  ].join('');
}

// keys go out in the order they were pressed
let queue = Promise.resolve();
const send = args => { queue = queue.then(() => invoke('keyboard_key', { text: null, vk: null, ctrl: false, shift: false, ...args })).catch(e => { $('kto').textContent = String(e); }); };

function latchOff() {
  if (!S.shift && !S.ctrl) return;
  S.shift = false; S.ctrl = false; draw();
}
function typeAt(i, j) {
  const L = S.lang === 'ar' ? AR : EN, [lower, upper] = L[i][j];
  if (S.ctrl) {                                   // Ctrl+ goes by the key's place: the same in both languages
    const base = EN[i] && EN[i][j] ? EN[i][j][0] : '';
    if (/[a-z0-9]/.test(base)) send({ vk: base.toUpperCase().charCodeAt(0), ctrl: true, shift: S.shift });
    latchOff(); return;
  }
  const up = S.lang === 'en' && /[a-z]/.test(lower) ? (S.shift !== S.caps) : S.shift;
  send({ text: up ? upper : lower });
  if (S.shift) { S.shift = false; draw(); }
}
function fnKey(id) {
  if (id === 'shift') { S.shift = !S.shift; draw(); return false; }
  if (id === 'caps') { S.caps = !S.caps; draw(); return false; }
  if (id === 'ctrl') { S.ctrl = !S.ctrl; draw(); return false; }
  if (id === 'lang') { S.lang = S.lang === 'ar' ? 'en' : 'ar'; S.shift = false; try { localStorage.setItem('orbisKeyboardLang', S.lang); } catch { /* for now only */ } draw(); return false; }
  if (id === 'space') { if (S.ctrl) latchOff(); send({ text: ' ' }); return true; }
  send({ vk: VK[id], ctrl: S.ctrl, shift: S.shift }); latchOff();
  return id === 'back' || id === 'left' || id === 'right' || id === 'up' || id === 'down';
}

// on the press, not the release; each finger on its own; held keys repeat
const held = new Map();
function press(b, e) {
  const fire = () => { if (b.dataset.t) { const [i, j] = b.dataset.t.split(',').map(Number); typeAt(i, j); return !S.ctrl && !S.shift; } return fnKey(b.dataset.f); };
  const key = b.dataset.t || b.dataset.f, repeats = fire();
  // drawing again replaces the buttons: mark the new one
  const now = document.querySelector(b.dataset.t ? `[data-t="${b.dataset.t}"]` : `[data-f="${b.dataset.f}"]`) || b;
  now.classList.add('hit');
  const h = { key, now, t: 0, r: 0 };
  if (repeats) h.t = setTimeout(() => { h.r = setInterval(fire, 45); }, 420);
  held.set(e.pointerId, h);
}
function release(id) {
  const h = held.get(id); if (!h) return;
  clearTimeout(h.t); clearInterval(h.r); held.delete(id);
  document.querySelectorAll('.hit').forEach(x => { if (![...held.values()].some(o => o.now === x)) x.classList.remove('hit'); });
}
$('krows').addEventListener('pointerdown', e => {
  const b = e.target.closest('.k'); if (!b) return;
  e.preventDefault();
  press(b, e);
});
addEventListener('pointerup', e => release(e.pointerId));
addEventListener('pointercancel', e => release(e.pointerId));
addEventListener('blur', () => [...held.keys()].forEach(release));
addEventListener('contextmenu', e => e.preventDefault());

// the title bar moves it
const grip = $('kgrip'); let drag = null;
grip.addEventListener('pointerdown', e => {
  if (e.target.closest('.kx')) return;
  e.preventDefault(); drag = { x: e.screenX, y: e.screenY, id: e.pointerId }; grip.setPointerCapture(e.pointerId);
});
grip.addEventListener('pointermove', e => {
  if (!drag || e.pointerId !== drag.id) return;
  const k = devicePixelRatio || 1, dx = Math.round((e.screenX - drag.x) * k), dy = Math.round((e.screenY - drag.y) * k);
  if (!dx && !dy) return;
  drag.x = e.screenX; drag.y = e.screenY;
  invoke('keyboard_move', { dx, dy }).catch(() => {});
});
grip.addEventListener('pointerup', () => { drag = null; });
$('kclose').addEventListener('pointerdown', e => { e.preventDefault(); invoke('keyboard_hide').catch(() => {}); });

// the top line: what it types into, and what Orbis found out about this PC
async function status() {
  if (document.hidden) return;
  let i; try { i = await invoke('keyboard_info', { mode: null }); } catch { return; }
  $('kto').innerHTML = i.target ? `Typing into <b dir="auto">${esc(i.target)}</b>` : 'Click where you want to type';
  const st = $('kstate');
  st.classList.toggle('yes', i.touch > 0);
  st.textContent = i.touch > 0 ? `TOUCH SCREEN · ${i.touch} FINGERS` : i.mode === 'always' ? 'NO TOUCH SCREEN · ALWAYS ON' : 'NO TOUCH SCREEN · SHOWN ON REQUEST';
}
draw(); status();
setInterval(status, 1000);
