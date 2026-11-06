'use strict';
// Orbis's on-screen keyboard. In an Orbis window it is a panel at the foot of that window; over another app the
// same keys are a floating window (keyboard.html, keyboard.rs). Nothing here ever takes the focus: keys answer on
// the press, by finger, pen or mouse, several at once, and repeat while held. English and Arabic; the choice is
// remembered. Nothing typed is kept. Each key goes through Windows, so what has the focus receives it like any key.
(() => {
  const { invoke } = window.__TAURI__.core;
  const { listen } = window.__TAURI__.event;
  const floating = document.body.classList.contains('oskwin');
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  const box = document.createElement('div');
  box.className = 'oskbox' + (floating ? '' : ' panel');
  box.hidden = !floating;
  box.setAttribute('aria-label', 'On-screen keyboard');
  box.innerHTML = `<div class="osk"><header class="oskh"><span class="oskbrand"><svg viewBox="0 0 22 22" aria-hidden="true"><circle cx="11" cy="11" r="3" fill="currentColor"/><circle cx="11" cy="11" r="8" fill="none" stroke="currentColor" stroke-width="1" stroke-dasharray="3 2"/></svg>ORBIS</span>
    <span class="oskto"></span><span class="oskstate"></span><button type="button" class="oskx" aria-label="Hide the keyboard" tabindex="-1">×</button></header><div class="oskrows"></div></div>`;
  document.body.appendChild(box);
  const q = s => box.querySelector(s), rowsEl = q('.oskrows'), oskEl = q('.osk');

  if (floating) {                                  // a window of its own has to find out the theme by itself
    const applyTheme = key => {
      const t = THEMES[key] || THEMES.ice, st = document.documentElement.style;
      for (const v of ['bg', 'bg2', 'acc', 'lit', 'ink', 'dim', 'line', 'heat']) st.setProperty('--' + v, t[v]);
    };
    invoke('status').then(st => applyTheme(st.settings.theme)).catch(() => {});
    listen('orbis-theme', e => applyTheme(e.payload));
  }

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
    const letter = S.lang === 'en' && /[a-z]/.test(lower), showUp = letter ? (S.shift !== S.caps) : S.shift;
    const face = showUp ? upper : lower, other = showUp ? lower : upper;
    return `<button type="button" class="oskk" tabindex="-1" data-t="${i},${j}" aria-label="${esc(face)}">${esc(face)}${letter ? '' : `<small>${esc(other)}</small>`}</button>`;
  };
  const fn = (id, face, cls = '', label = id) => `<button type="button" class="oskk fn ${cls}" tabindex="-1" data-f="${id}" aria-label="${label}">${face}</button>`;
  function draw() {
    const L = S.lang === 'ar' ? AR : EN, row = i => L[i].map((p, j) => keyHtml(i, j, p[0], p[1])).join('');
    oskEl.classList.toggle('ar', S.lang === 'ar');
    rowsEl.innerHTML = [
      `<div class="oskrow">${row(0)}${fn('back', svg('back'), 'oskw2', 'Backspace')}</div>`,
      `<div class="oskrow">${fn('tab', 'TAB', 'oskw15', 'Tab')}${row(1)}</div>`,
      `<div class="oskrow">${fn('caps', 'CAPS', `oskw175${S.caps ? ' on' : ''}`, 'Caps lock')}${row(2)}${fn('enter', svg('enter'), 'oskw225 go', 'Enter')}</div>`,
      `<div class="oskrow">${fn('shift', svg('shift'), `oskw225${S.shift ? ' on' : ''}`, 'Shift')}${row(3)}${fn('shift', svg('shift'), `oskw225${S.shift ? ' on' : ''}`, 'Shift')}</div>`,
      `<div class="oskrow">${fn('ctrl', 'CTRL', `oskw125${S.ctrl ? ' on' : ''}`, 'Control')}${fn('esc', 'ESC', '', 'Escape')}${fn('lang', S.lang === 'ar' ? 'EN' : 'عربي', 'oskw125', S.lang === 'ar' ? 'Switch to English' : 'Switch to Arabic')}<button type="button" class="oskk space oskw6" tabindex="-1" data-f="space" aria-label="Space">${S.lang === 'ar' ? 'مسافة' : 'SPACE'}</button>${fn('left', svg('left'), '', 'Left')}${fn('up', svg('up'), '', 'Up')}${fn('down', svg('down'), '', 'Down')}${fn('right', svg('right'), '', 'Right')}</div>`,
    ].join('');
  }

  // keys go out in the order they were pressed
  let queue = Promise.resolve();
  const send = args => { queue = queue.then(() => invoke('keyboard_key', { text: null, vk: null, ctrl: false, shift: false, ...args })).catch(e => { q('.oskto').textContent = String(e); }); };

  function latchOff() { if (S.shift || S.ctrl) { S.shift = false; S.ctrl = false; draw(); } }
  function typeAt(i, j) {
    const L = S.lang === 'ar' ? AR : EN, [lower, upper] = L[i][j];
    if (S.ctrl) {                                 // Ctrl+ goes by the key's place: the same in both languages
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
    const repeats = fire();
    // drawing again replaces the buttons: mark the new one
    const now = rowsEl.querySelector(b.dataset.t ? `[data-t="${b.dataset.t}"]` : `[data-f="${b.dataset.f}"]`) || b;
    now.classList.add('hit');
    const h = { now, t: 0, r: 0 };
    if (repeats) h.t = setTimeout(() => { h.r = setInterval(fire, 45); }, 420);
    held.set(e.pointerId, h);
  }
  function release(id) {
    const h = held.get(id); if (!h) return;
    clearTimeout(h.t); clearInterval(h.r); held.delete(id);
    rowsEl.querySelectorAll('.hit').forEach(x => { if (![...held.values()].some(o => o.now === x)) x.classList.remove('hit'); });
  }
  // nothing on it takes the focus, so the box you are typing in keeps it
  box.addEventListener('pointerdown', e => { e.preventDefault(); e.stopPropagation(); const b = e.target.closest('.oskk'); if (b) press(b, e); });
  box.addEventListener('mousedown', e => e.preventDefault());
  box.addEventListener('click', e => e.stopPropagation());
  addEventListener('pointerup', e => release(e.pointerId));
  addEventListener('pointercancel', e => release(e.pointerId));
  addEventListener('blur', () => [...held.keys()].forEach(release));
  box.addEventListener('contextmenu', e => e.preventDefault());
  q('.oskx').addEventListener('pointerdown', () => invoke('keyboard_hide').catch(() => {}));

  // the floating one moves by its title bar
  if (floating) {
    const grip = q('.oskh'); let drag = null;
    grip.addEventListener('pointerdown', e => {
      if (e.target.closest('.oskx')) return;
      drag = { x: e.screenX, y: e.screenY, id: e.pointerId }; grip.setPointerCapture(e.pointerId);
    });
    grip.addEventListener('pointermove', e => {
      if (!drag || e.pointerId !== drag.id) return;
      const k = devicePixelRatio || 1, dx = Math.round((e.screenX - drag.x) * k), dy = Math.round((e.screenY - drag.y) * k);
      if (!dx && !dy) return;
      drag.x = e.screenX; drag.y = e.screenY;
      invoke('keyboard_move', { dx, dy }).catch(() => {});
    });
    grip.addEventListener('pointerup', () => { drag = null; });
  }

  // the top line: what it types into (floating), and what Orbis found out about this PC
  async function status() {
    if (box.hidden || document.hidden) return;
    let i; try { i = await invoke('keyboard_info', { mode: null }); } catch { return; }
    q('.oskto').innerHTML = !floating ? '' : i.target ? `Typing into <b dir="auto">${esc(i.target)}</b>` : 'Click where you want to type';
    const st = q('.oskstate');
    st.classList.toggle('yes', i.touch > 0);
    st.textContent = i.touch > 0 ? `TOUCH SCREEN · ${i.touch} FINGERS` : i.mode === 'always' ? 'NO TOUCH SCREEN · ALWAYS ON' : 'NO TOUCH SCREEN · SHOWN ON REQUEST';
  }
  setInterval(status, 1000);

  // inside an Orbis window: the window makes room for it
  function panel(on) {
    box.hidden = !on;
    document.body.classList.toggle('kbup', on);
    if (on) {
      document.documentElement.style.setProperty('--kbh', box.offsetHeight + 16 + 'px');
      status();
      // what you were typing into stays in view, and the search box takes the keys if nothing else has them
      const t = document.activeElement;
      if ((!t || t === document.body) && document.getElementById('q')) document.getElementById('q').focus();
    }
    dispatchEvent(new Event('resize'));
  }
  if (!floating) {
    listen('keyboard-panel', e => panel(!!e.payload));
    invoke('keyboard_here').then(on => { if (on) panel(true); }).catch(() => {});
    addEventListener('resize', () => { if (!box.hidden) document.documentElement.style.setProperty('--kbh', box.offsetHeight + 16 + 'px'); });
  }
  draw(); status();
})();
