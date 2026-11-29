'use strict';
// The search board: what you searched for, laid out on a sheet of glass over the map. The sheet swings up, blocks
// of data settle into words, the frames along the foot fill one at a time, and a picture spreads open to fill the
// glass. It shows the search's own results (nothing is searched twice), plus the Wikipedia article whose title is
// the search - asked only here, never while typing, and it can be switched off on the board.
// Ctrl+Enter or BOARD opens it; Esc closes one level; left and right change page (a finger swipes).
(() => {
  const FRAMES = 10;
  const mount = html => { const t = document.createElement('template'); t.innerHTML = html.trim(); return document.body.appendChild(t.content.firstChild); };
  const board = mount(`<section class="glass" id="glass" role="dialog" aria-modal="true" aria-label="Search board" hidden>
    <div class="glbar"><span class="glmark">ORBIS<small id="glsrc"></small></span><div class="glq" id="glq" dir="auto"></div>
      <div class="glside"><button type="button" class="glchip" id="glwiki" title="Look up an article on Wikipedia when the board opens (the search words go to Wikipedia)">WIKIPEDIA</button><button type="button" class="glx" id="glclose" aria-label="Close the board">×</button></div></div>
    <div class="glc" id="glc"></div>
    <div class="glstrip" id="glstrip" aria-label="Top results"></div>
  </section>`);
  const zoomEl = mount('<div class="glzoom" id="glzoom" hidden><img id="glzi" alt=""><div class="glzcap" id="glzc"></div></div>');
  const G = { drawn: {}, quiet: 0, open: false, q: '', page: 0, pages: [], frames: [], wiki: null, wikiFor: '', sig: '', timer: 0, pics: [], zoom: null, seq: 0, list: [] };
  // the Wikipedia article on the board: off until its chip turns it on (the search's words go to wikipedia.org)
  const wikiOn = () => { try { return localStorage.getItem('orbisBoardWiki') === 'on'; } catch { return false; } };
  const pathsOf = h => { try { return hitPath(h); } catch { return ''; } };
  const extLower = h => (h.name || '').includes('.') ? h.name.split('.').pop().toLowerCase() : '';
  const isFolder = h => h.kind === K.DIR || h.kind === K.TOOL || h.kind === K.DRIVE;
  const isPic = h => !isFolder(h) && QL_IMG.includes(extLower(h));
  const isVid = h => !isFolder(h) && QL_VID.includes(extLower(h));

  // ---------- what the search found, once each ----------
  // The search's real matches come first: the words in a file's name, then the words inside it, then names and folders
  // with a word starting that way ("Iraq" finds "Iraqi"). A word buried in a longer one isn't a match here: "Iran" is
  // in TIRANA and MirandaNotes, which the plain list shows, since that is what a search of names does. Search by meaning always answers with its nearest guesses, however far off they are (a
  // country's name brings back unrelated PDFs), so on the board a guess has to earn its place: for a few words it must
  // contain them; for a sentence, which is what meaning is good at, it must be a strong match.
  const SENTENCE_WORDS = 4, STRONG_MEANING = 50;
  // words as a person reads them: MirandaNotes is Miranda and Notes
  const wordsOf = t => (t || '').replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const startsWord = (w, words) => words.some(n => n.startsWith(w) || n.startsWith('\u0627\u0644' + w));   // Arabic's "the" comes first
  function meaningEarnsPlace(h, want) {
    if (want.length >= SENTENCE_WORDS) return (h.pct || 0) >= STRONG_MEANING;
    const text = (h.name + ' ' + (h.snip || '')).toLowerCase();
    return want.length > 0 && want.every(w => text.includes(w));
  }
  function gather() {
    const seen = new Set(), list = [], want = wordsOf(pq.text);
    const add = h => {
      const p = pathsOf(h); if (!p) return;
      const key = !isFolder(h) && h.size ? (h.name + '|' + h.size).toLowerCase() : p.toLowerCase();   // the same file in two places shows once
      if (seen.has(key)) return; seen.add(key); list.push(h);
    };
    const named = h => { const n = wordsOf(h.name); return want.length > 0 && want.every(w => n.includes(w)); };
    if (typeof photos !== 'undefined' && photos && photos.q === pq.text) photos.sets.forEach(s => s.hits.forEach(add));
    nameHits.filter(named).forEach(add);
    if (typeof exact !== 'undefined' && exact && exact.q === pq.text) exact.hits.forEach(add);
    const wordStart = h => { const n = wordsOf(pathsOf(h)); return !want.length || want.every(w => startsWord(w, n)); };
    nameHits.filter(wordStart).forEach(add);
    semHits.filter(h => meaningEarnsPlace(h, want)).forEach(add);
    if (typeof arcs !== 'undefined' && arcs && arcs.q === pq.text) arcs.hits.filter(wordStart).forEach(add);
    return list;
  }
  const kindName = h => isFolder(h) ? 'Folders' : isPic(h) ? 'Pictures' : isVid(h) ? 'Video' : QL_AUD.includes(extLower(h)) ? 'Sound'
    : /^(pdf|docx?|xlsx?|xlsm|pptx?|txt|md|csv|rtf|odt)$/.test(extLower(h)) ? 'Documents' : QL_TEXT.includes(extLower(h)) ? 'Code and text' : 'Other files';
  const KIND_TINT = { Folders: 'var(--acc)', Pictures: '#ff9fb2', Video: '#c8a2ff', Sound: '#7dffb0', Documents: 'var(--heat)', 'Code and text': '#7fd8d0', 'Other files': 'var(--dim)' };

  function facts(list) {
    const files = list.filter(h => !isFolder(h)), byKind = new Map(), places = new Map();
    list.forEach(h => { const k = kindName(h); byKind.set(k, (byKind.get(k) || 0) + 1); });
    files.forEach(h => {
      const p = pathsOf(h); if (inArc(p)) return;
      const dir = placeOf(p); if (!dir) return;
      places.set(dir, (places.get(dir) || 0) + 1);
    });
    const dated = files.filter(h => h.mtime), newest = dated.reduce((a, b) => (!a || b.mtime > a.mtime ? b : a), null), largest = files.reduce((a, b) => (!a || (b.size || 0) > (a.size || 0) ? b : a), null);
    return { files, byKind: [...byKind].sort((a, b) => b[1] - a[1]), places: [...places].sort((a, b) => b[1] - a[1]).slice(0, 5), newest, largest };
  }

  // ---------- the pages ----------
  const snipHtml = s => esc(s || '').replace(/\u0001/g, '<mark>').replace(/\u0002/g, '</mark>');
  const summaryOf = list => {
    if (G.wiki && G.wiki.extract) return { label: 'FROM WIKIPEDIA', html: esc(G.wiki.extract) + (G.wiki.url ? ` <a href="#" data-glurl="${esc(G.wiki.url)}">READ IT ›</a>` : '') };
    if (typeof ans !== 'undefined' && ans && !ans.busy && ans.q === pq.text && ans.list[0]) return { label: 'FROM ' + fileName(ans.list[0].path).toUpperCase(), html: markWords(ans.list[0].passage, ans.q) };
    const s = list.find(h => h.snip);
    if (s) return { label: 'FROM ' + s.name.toUpperCase(), html: snipHtml(s.snip) };
    return null;
  };
  function overviewPage(list) {
    const f = facts(list), sum = summaryOf(list), hero = G.wiki && G.wiki.image ? null : G.pics[0];
    let d = 0;
    const r = html => `<div class="glr" style="--d:${d++}">${html}</div>`;
    const heroHtml = G.wiki && G.wiki.image ? `<div class="glhero"><img src="${G.wiki.image}" alt=""></div>`
      : hero ? `<button type="button" class="glhero" data-glpic="0"><img src="${thumbSrc(pathsOf(hero))}" alt=""></button>`
      : `<div class="glhero"><span class="glglyph" aria-hidden="true">${esc((pq.text.trim()[0] || '?').toUpperCase())}</span></div>`;
    const stat = (k, v, title) => `<div><dt>${k}</dt><dd title="${esc(title || v)}" dir="auto">${esc(v)}</dd></div>`;
    const statHtml = [stat('FOUND', num(list.length)), f.newest ? stat('NEWEST', day(f.newest.mtime).split(',')[0], f.newest.name) : '', f.largest && f.largest.size ? stat('LARGEST', fmt(f.largest.size), f.largest.name) : '', f.places.length ? stat('MOST IN', f.places[0][0].split('\\').pop() || f.places[0][0], f.places[0][0]) : ''].join('');
    const allN = list.length || 1;
    return `<div class="gloverview">${heroHtml}<div>
      ${sum ? `<div class="glsec"><h5 class="glh5">${esc(sum.label)}</h5>${r(`<p class="glsum" dir="auto">${sum.html}</p>`)}</div>` : ''}
      ${list.length ? `<div class="glsec"><h5 class="glh5">ON THIS PC</h5>${r(`<dl class="glfacts">${statHtml}</dl>`)}</div>
      <div class="glsec"><h5 class="glh5">WHAT IT IS</h5>${r(`<div class="glmix">${f.byKind.map(([k, n]) => `<i style="flex:${n / allN};background:${KIND_TINT[k]}" title="${k}: ${n}"></i>`).join('')}</div><div class="gllegend">${f.byKind.map(([k, n]) => `<span><i style="background:${KIND_TINT[k]}"></i>${k} <b>${num(n)}</b></span>`).join('')}</div>`)}</div>` : ''}
      ${list.length ? `<div class="glsec glcols"><div><h5 class="glh5">BEST MATCHES</h5><div class="glrows">${list.slice(0, 5).map((h, i) => rowHtml(h, i, true)).join('')}</div></div>
        ${f.places.length ? `<div><h5 class="glh5">WHERE IT IS</h5>${r(`<div class="glplaces">${f.places.map(([p, n]) => `<button type="button" class="glplace" data-glplace="${esc(p)}" title="${esc(p)}"><span dir="auto">${esc(shortPath(p))}</span><b>${num(n)}</b></button>`).join('')}</div>`)}</div>` : ''}</div>` : ''}
      ${!sum && !list.length ? `<div class="glnone">${!wikiOn() || pq.filters || pq.only ? 'Nothing found for this on this PC.' + (wikiOn() ? '' : ' Press WIKIPEDIA to look it up there.') : G.wikiFor === pq.text ? 'Nothing found for this, on this PC or on Wikipedia.' : 'Looking…'}</div>` : ''}
    </div></div>`;
  }
  function rowHtml(h, i, brief) {
    const p = pathsOf(h), folder = isFolder(h), why = h.src === 'sem' ? `${h.pct}% by meaning · ` : h.exact ? 'inside it · ' : '';
    const meta = why + (folder ? (h.node ? itemsN(h.node.count) : 'folder') : `${fmt(h.size)}${h.mtime ? ' · ' + day(h.mtime).split(',')[0] : ''}`);
    return `<button type="button" class="glrow glr" style="--d:${Math.min(i, 14)}" data-glhit="${i}"><span class="glk" style="color:${tintOf(h)}">${esc(extOf(h.name, h.kind))}</span><span class="gln" dir="auto">${esc(h.name)}</span><span class="glm">${esc(meta)}</span>
      ${h.snip && !brief ? `<span class="gls" dir="auto">${snipHtml(h.snip)}</span>` : ''}<span class="glp" dir="auto" title="${esc(showPath(p))}">${esc(inArc(p) ? shortPlace(p) : shortPath(placeOf(p) || p))}</span></button>`;
  }
  function buildPages(list) {
    G.list = list;
    const docs = list.map((h, i) => [h, i]).filter(([h]) => !isPic(h) && !isVid(h) && !isFolder(h)).slice(0, 80);
    const folders = list.map((h, i) => [h, i]).filter(([h]) => isFolder(h)).slice(0, 60);
    const vids = list.filter(isVid);
    G.pics = list.filter(h => (isPic(h) || isVid(h)) && !inArc(pathsOf(h)));
    const pages = [{ key: 'overview', label: 'OVERVIEW', html: overviewPage(list) }];
    if (docs.length) pages.push({ key: 'docs', label: 'DOCUMENTS', n: docs.length, html: `<div class="glrows">${docs.map(([h, i]) => rowHtml(h, i)).join('')}</div>` });
    if (G.pics.length) pages.push({ key: 'pics', label: vids.length === G.pics.length ? 'VIDEO' : vids.length ? 'PICTURES AND VIDEO' : 'PICTURES', n: G.pics.length, html: `<div class="glwall">${G.pics.slice(0, 120).map((h, i) => `<button type="button" class="glpic" data-glpic="${i}" title="${esc(h.name)}"><i><img src="${thumbSrc(pathsOf(h))}" alt="" loading="lazy" decoding="async"></i><small>${fmt(h.size)} · ${esc(extLower(h))}</small></button>`).join('')}</div>` });
    if (folders.length) pages.push({ key: 'folders', label: 'FOLDERS', n: folders.length, html: `<div class="glrows">${folders.map(([h, i]) => rowHtml(h, i)).join('')}</div>` });
    // other sources add their own page (their pick() handles a click on [data-glx])
    (window.orbisBoardPages || []).forEach(fn => { try { const p = fn(); if (p) pages.push(p); } catch { /* a source that isn't ready */ } });
    return pages;
  }

  // ---------- drawing ----------
  function drawTitle(animate) {
    const t = G.wiki && G.wiki.title ? G.wiki.title : pq.text.trim(), sub = G.wiki && G.wiki.description ? G.wiki.description : '';
    const h = $('glt2'); if (!h) return;
    $('gltsub').textContent = sub;
    clearInterval(G.typing);
    if (!animate || matchMedia('(prefers-reduced-motion: reduce)').matches) { h.textContent = t; h.title = t; return; }
    h.title = t; let i = 0; h.textContent = '';
    G.typing = setInterval(() => { h.textContent = t.slice(0, ++i); if (i >= t.length) clearInterval(G.typing); }, 26);
  }
  function drawTabs() {
    $('gltabs').innerHTML = G.pages.map((p, i) => `<button type="button" data-gltab="${i}" class="${i === G.page ? 'on' : ''}" aria-pressed="${i === G.page}">${p.label}${p.n ? `<b>${num(p.n)}</b>` : ''}</button>`).join('');
  }
  function drawPages(again) {
    const el = $('glpages');
    if (G.page >= G.pages.length) G.page = 0;
    const sameKeys = again && el.children.length === G.pages.length && G.pages.every((p, i) => el.children[i].dataset.key === p.key);
    if (sameKeys) {
      // only a page whose contents changed is drawn again, without replaying its arrival; you stay where you are
      G.pages.forEach((p, i) => {
        if (G.drawn[p.key] === p.html) return;
        const c = el.children[i], top = c.scrollTop;
        c.innerHTML = p.html; c.scrollTop = top;
        c.querySelectorAll('.glr').forEach(x => x.classList.remove('glr'));
      });
    } else {
      el.innerHTML = G.pages.map(p => `<div class="glpage" data-key="${p.key}">${p.html}</div>`).join('');
      G.quiet = performance.now() + 700;
      el.scrollLeft = el.clientWidth * G.page;
      if (again) el.querySelectorAll('.glr').forEach(x => x.classList.remove('glr'));
    }
    G.drawn = Object.fromEntries(G.pages.map(p => [p.key, p.html]));
    drawTabs();
  }
  function goPage(i) {
    const el = $('glpages'); if (!el || !G.pages.length) return;
    G.page = (i + G.pages.length) % G.pages.length; G.quiet = performance.now() + 700;
    el.scrollTo({ left: el.clientWidth * G.page, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    drawTabs();
  }
  function drawFrames() {
    const el = $('glstrip');
    if (!el.children.length) el.innerHTML = Array.from({ length: FRAMES }, () => '<button type="button" class="glf" tabindex="-1"><i></i><small></small></button>').join('');
    // pictures first (that is what a frame is for), then what the search ranked highest
    const want = [...G.pics, ...G.list.filter(h => !G.pics.includes(h))].slice(0, FRAMES);
    want.forEach((h, i) => {
      const fr = el.children[i], p = pathsOf(h);
      if (G.frames[i] === p) return;
      G.frames[i] = p;
      const my = G.seq, fill = inner => {
        if (my !== G.seq) return;
        fr.classList.add('full'); fr.classList.remove('spare'); fr.tabIndex = 0; fr.dataset.glf = p; fr.title = h.name;
        fr.querySelector('i').outerHTML = `<i>${inner}</i>`;
        fr.querySelector('small').textContent = isFolder(h) ? h.name : `${fmt(h.size)} · ${extLower(h) || 'file'}`;
      };
      const tile = `<b style="color:${tintOf(h)}">${esc(extOf(h.name, h.kind))}</b>`;
      // one at a time, each only when its picture is ready
      setTimeout(() => {
        if (my !== G.seq) return;
        if (isFolder(h) || inArc(p)) { fill(tile); return; }
        const im = new Image();
        im.onload = () => fill(`<img src="${im.src}" alt="">`);
        im.onerror = () => fill(tile);
        im.src = thumbSrc(p);
      }, 420 + i * 150);
    });
    // frames nothing will fill fade away once the others have landed
    const my = G.seq;
    setTimeout(() => { if (my !== G.seq) return; [...el.children].forEach((f, i) => { f.classList.toggle('spare', i >= want.length); }); }, 500 + FRAMES * 150);
  }
  function refresh(first) {
    if (!G.open) return;
    G.pages = buildPages(gather());
    drawPages(!first);
    drawFrames();
    $('glsrc').textContent = [G.list.length ? 'THIS PC' : '', G.wiki ? 'WIKIPEDIA' : ''].filter(Boolean).join(' + ');
  }
  // the search may still be arriving (its slower parts land later): picks them up without replaying the entrance
  const signature = () => [nameHits.length, semHits.length, typeof exact !== 'undefined' && exact ? exact.hits.length : 0, typeof arcs !== 'undefined' && arcs ? arcs.hits.length : 0, typeof ans !== 'undefined' && ans ? ans.busy : 0,
    typeof gFound !== 'undefined' && gFound ? gFound.q + (gFound.mail || []).length : ''].join('|');

  async function askWiki(q, my) {
    if (!wikiOn() || pq.filters || pq.only) { G.wikiFor = q; return; }
    let w = null;
    try { w = await invoke('wiki_lookup', { q }); } catch { /* offline: the board stands without it */ }
    if (my !== G.seq || !G.open) return;
    G.wiki = w; G.wikiFor = q;
    refresh(false); drawTitle(!!w);
    if (w) { const sum = $('glpages').querySelector('.glsum'); if (sum) { sum.parentElement.classList.add('glr'); sum.parentElement.style.setProperty('--d', 0); } }
  }

  // ---------- open and close ----------
  function open() {
    if (G.open || !searching() || (typeof gOnly === 'function' && gOnly())) return;
    if (typeof qlOn !== 'undefined' && qlOn) closeQuick();
    G.open = true; G.q = pq.text; G.page = 0; G.drawn = {}; G.frames = []; G.wiki = null; G.wikiFor = ''; G.seq++; G.sig = signature();
    document.body.classList.add('glassed');
    board.hidden = false;
    $('glq').textContent = pq.text.trim();
    $('glwiki').setAttribute('aria-pressed', wikiOn());
    $('glstrip').innerHTML = '';
    // the sheet is built again each time, so its entrance plays again
    $('glc').outerHTML = `<div class="glc" id="glc"><div class="glh"><div class="gltabs" id="gltabs"></div><div class="glt"><h2 id="glt2" dir="auto"></h2><small id="gltsub" dir="auto"></small></div></div><div class="glpages" id="glpages"></div></div>`;
    refresh(true); drawTitle(true);
    askWiki(pq.text.trim(), G.seq);
    clearInterval(G.timer);
    G.timer = setInterval(() => { const s = signature(); if (s !== G.sig) { G.sig = s; refresh(false); } }, 400);
  }
  function close() {
    if (!G.open) return;
    G.open = false; G.seq++; clearInterval(G.timer); clearInterval(G.typing); closeZoom(true);
    board.hidden = true; document.body.classList.remove('glassed');
    $('glc').innerHTML = ''; $('glstrip').innerHTML = '';
    if (typeof qlOn !== 'undefined' && qlOn) closeQuick();
  }

  // ---------- a picture spreads open ----------
  const fitBox = (w, h) => { const mw = innerWidth - 80, mh = innerHeight - 96, s = Math.min(mw / w, mh / h); const W = w * s, H = h * s; return { l: (innerWidth - W) / 2, t: (innerHeight - 40 - H) / 2, w: W, h: H }; };
  const place = (img, b) => { img.style.left = b.l + 'px'; img.style.top = b.t + 'px'; img.style.width = b.w + 'px'; img.style.height = b.h + 'px'; };
  function openZoom(i, from) {
    const h = G.pics[i]; if (!h) return;
    if (isVid(h)) { openQuick(h); return; }
    const p = pathsOf(h), img = $('glzi'), my = ++G.zoomSeq;
    G.zoom = { i, h, from };
    const r = from ? from.getBoundingClientRect() : null;
    img.onload = null; img.src = thumbSrc(p);
    const start = r ? { l: r.left, t: r.top, w: r.width, h: r.height } : fitBox(4, 3);
    place(img, start); img.style.transition = 'none'; zoomEl.hidden = false; void img.offsetWidth; img.style.transition = '';
    const cap = dims => { $('glzc').innerHTML = `<b dir="auto">${esc(h.name)}</b><span>${dims ? dims + ' · ' : ''}${fmt(h.size)} · ${esc(extLower(h))}</span>${G.pics.length > 1 ? `<span>${i + 1} / ${num(G.pics.length)}</span>` : ''}<button type="button" data-glz="open_item">OPEN</button><button type="button" data-glz="reveal_item">FOLDER</button>`; };
    cap('');
    const full = new Image();
    full.onload = () => { if (my !== G.zoomSeq) return; img.src = full.src; place(img, fitBox(full.naturalWidth, full.naturalHeight)); cap(`${full.naturalWidth} × ${full.naturalHeight}`); };
    full.src = window.__TAURI__.core.convertFileSrc(p);
    requestAnimationFrame(() => { if (my === G.zoomSeq && !full.complete) place(img, fitBox(start.w || 4, start.h || 3)); });
  }
  function closeZoom(now) {
    if (!G.zoom) return;
    const { from } = G.zoom, img = $('glzi'); G.zoom = null; G.zoomSeq++;
    const r = from && from.isConnected ? from.getBoundingClientRect() : null;
    if (now || !r || matchMedia('(prefers-reduced-motion: reduce)').matches) { zoomEl.hidden = true; img.src = ''; return; }
    place(img, { l: r.left, t: r.top, w: r.width, h: r.height });
    setTimeout(() => { if (!G.zoom) { zoomEl.hidden = true; img.src = ''; } }, 300);
  }
  G.zoomSeq = 0;

  // ---------- hands ----------
  const openHit = h => { if (h) openQuick(h); };
  board.addEventListener('click', e => {
    const t = e.target;
    if (t.closest('#glclose')) { close(); return; }
    const wiki = t.closest('#glwiki');
    if (wiki) {
      const on = !wikiOn();
      try { localStorage.setItem('orbisBoardWiki', on ? 'on' : 'off'); } catch { /* it stays as it is */ }
      wiki.setAttribute('aria-pressed', on);
      if (on) askWiki(pq.text.trim(), G.seq); else { G.wiki = null; refresh(false); drawTitle(false); }
      return;
    }
    const tab = t.closest('[data-gltab]'); if (tab) { goPage(+tab.dataset.gltab); return; }
    const url = t.closest('[data-glurl]'); if (url) { e.preventDefault(); invoke('open_link', { url: url.dataset.glurl }).catch(err => toast(String(err))); return; }
    const pic = t.closest('[data-glpic]'); if (pic) { openZoom(+pic.dataset.glpic, pic); return; }
    const hit = t.closest('[data-glhit]'); if (hit) { const h = G.list[+hit.dataset.glhit]; if (h && isFolder(h)) act('open_item', h); else openHit(h); return; }
    const place2 = t.closest('[data-glplace]'); if (place2) { invoke('explorer_open', { path: place2.dataset.glplace }).catch(err => toast(String(err))); return; }
    const x = t.closest('[data-glx]');
    if (x) { const pg = G.pages.find(p => p.key === x.closest('.glpage').dataset.key); if (pg && pg.pick) pg.pick(x.dataset.glx); return; }
    const fr = t.closest('.glf.full');
    if (fr) {
      const i = G.pics.findIndex(h => pathsOf(h) === fr.dataset.glf);
      if (i >= 0) { openZoom(i, fr); return; }
      const h = G.list.find(x2 => pathsOf(x2) === fr.dataset.glf);
      if (h && isFolder(h)) act('open_item', h); else openHit(h);
    }
  });
  zoomEl.addEventListener('click', e => {
    const b = e.target.closest('[data-glz]');
    if (b) { if (G.zoom) act(b.dataset.glz, G.zoom.h); return; }
    if (!e.target.closest('.glzcap')) closeZoom();
  });
  // a swipe (a finger's own scrolling, or a drag with the mouse) lands on a page
  let dragX = null;
  board.addEventListener('pointerdown', e => {
    if (e.pointerType !== 'mouse' || e.button !== 0 || e.target.closest('button,a,.glsum')) return;
    const el = e.target.closest('#glpages'); if (el) dragX = { x: e.clientX, left: el.scrollLeft, el };
  });
  addEventListener('pointermove', e => { if (dragX) { dragX.el.style.scrollSnapType = 'none'; dragX.el.scrollLeft = dragX.left - (e.clientX - dragX.x); } });
  addEventListener('pointerup', e => {
    if (!dragX) return;
    const { el, x, left } = dragX; dragX = null; el.style.scrollSnapType = '';
    const moved = e.clientX - x, w = el.clientWidth;
    if (Math.abs(moved) > w * .12) goPage(Math.max(0, Math.min(G.pages.length - 1, Math.round(left / w) + (moved < 0 ? 1 : -1))));
    else goPage(Math.round(left / w));
  });
  board.addEventListener('scroll', e => {
    if (e.target.id !== 'glpages' || dragX || performance.now() < G.quiet) return;   // only a swipe changes the page by itself
    const i = Math.round(e.target.scrollLeft / (e.target.clientWidth || 1));
    if (i !== G.page) { G.page = i; drawTabs(); }
  }, true);

  addEventListener('keydown', e => {
    if (e.ctrlKey && e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); if (G.open) close(); else open(); return; }
    if (!G.open) return;
    if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation();
      if (typeof qlOn !== 'undefined' && qlOn) closeQuick(); else if (G.zoom) closeZoom(); else close();
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault(); e.stopPropagation();
      const d = e.key === 'ArrowRight' ? 1 : -1;
      if (G.zoom) { const n = (G.zoom.i + d + G.pics.length) % G.pics.length; if (!isVid(G.pics[n])) openZoom(n, null); }
      else if (!(typeof qlOn !== 'undefined' && qlOn)) goPage(G.page + d);
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || (e.key === 'Enter' && !e.target.closest('button'))) {
      e.stopPropagation();   // the list behind the board keeps its place
    }
  }, true);
  // typing again means a new search: back to the list
  $('q').addEventListener('input', close);

  // the way in: BOARD on the results
  const go = $('glassgo');
  if (go) {
    go.onclick = () => open();
    const shown = () => { go.hidden = !(searching() && !(typeof gOnly === 'function' && gOnly()) && rows.length); };
    new MutationObserver(shown).observe($('rlist'), { childList: true });
  }
  window.orbisBoard = { open, close, get on() { return G.open; }, refresh: () => refresh(false) };
})();
