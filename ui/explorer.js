// Orbis Explorer: a file explorer window in Orbis's look. Folders come straight from the disk (fs_list), in a
// list with sortable columns or as icons with thumbnails, in tabs. Everything that changes files goes through
// Windows (explorer.rs): copy, move and delete show Windows' progress and questions and can be undone in
// Explorer; the clipboard is Explorer's; the right-click menu is Windows' own. Files drag in from anywhere
// and out to anywhere (dragging past the window's edge hands them to Windows).
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmt = b => b >= 1e12 ? (b / 1e12).toFixed(2) + ' TB' : b >= 1e9 ? (b / 1e9).toFixed(b >= 1e11 ? 0 : 1) + ' GB'
  : b >= 1e6 ? (b / 1e6).toFixed(1) + ' MB' : b >= 1e3 ? Math.round(b / 1e3) + ' KB' : b + ' B';
const day = s => s ? new Date(s * 1000).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }).replace(',', '') : '';
const thumb = (p, s) => 'http://thumb.localhost/' + encodeURIComponent(p) + '?s=' + s;
const join = (dir, name) => dir.endsWith('\\') ? dir + name : dir + '\\' + name;
const driveOf = p => /^[a-z]:/i.test(p) ? p.slice(0, 2).toUpperCase() : p.startsWith('\\\\') ? p.split('\\').slice(0, 4).join('\\').toLowerCase() : '';
let tt = 0;
function toast(m) { const t = $('toast'); t.textContent = m; t.hidden = false; clearTimeout(tt); tt = setTimeout(() => t.hidden = true, 2600); }

// ---------------------------------------------------------------- look: the theme Orbis uses
function applyTheme(key) {
  const t = THEMES[key] || THEMES.ice, st = document.documentElement.style;
  for (const v of ['bg', 'bg2', 'acc', 'lit', 'ink', 'dim', 'panel', 'line', 'heat']) st.setProperty('--' + v, t[v]);
  document.documentElement.classList.toggle('light', !!t.light);
}
invoke('status').then(st => applyTheme(st.settings.theme)).catch(() => {});
listen('orbis-theme', e => applyTheme(e.payload));

const FOLDER = '<svg viewBox="0 0 20 18" aria-hidden="true"><path d="M1 3.2A1.7 1.7 0 0 1 2.7 1.5h4.4l2 2.2h8.2A1.7 1.7 0 0 1 19 5.4v9.4a1.7 1.7 0 0 1-1.7 1.7H2.7A1.7 1.7 0 0 1 1 14.8z" fill="#e8b84a"/><path d="M1 6.2h18v8.6a1.7 1.7 0 0 1-1.7 1.7H2.7A1.7 1.7 0 0 1 1 14.8z" fill="#ffd36b"/></svg>';
const FILE = '<svg viewBox="0 0 18 20" aria-hidden="true"><path d="M3 1h8l5 5v12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1z" fill="color-mix(in srgb,var(--acc) 22%,transparent)" stroke="var(--acc)" stroke-width="1"/><path d="M11 1v5h5" fill="none" stroke="var(--acc)" stroke-width="1"/></svg>';
const DRIVE = kind => `<svg width="34" height="26" viewBox="0 0 34 26" aria-hidden="true"><rect x="1" y="5" width="32" height="16" rx="3" fill="none" stroke="var(--acc)" stroke-width="1.4"/><circle cx="27" cy="13" r="1.8" fill="${kind === 'usb' ? '#7dffb0' : 'var(--acc)'}"/>${kind === 'system' ? '<path d="M6 10h4v6H6zM11 10h4v6h-4z" fill="var(--acc)" opacity=".7"/>' : ''}</svg>`;
const KINDS = { pdf: 'PDF document', doc: 'Word document', docx: 'Word document', xls: 'Excel sheet', xlsx: 'Excel sheet', csv: 'CSV table', ppt: 'PowerPoint', pptx: 'PowerPoint', txt: 'Text', md: 'Markdown', jpg: 'Picture', jpeg: 'Picture', png: 'Picture', gif: 'Picture', webp: 'Picture', heic: 'Picture', bmp: 'Picture', svg: 'Drawing', mp4: 'Video', mkv: 'Video', mov: 'Video', avi: 'Video', webm: 'Video', mp3: 'Audio', wav: 'Audio', m4a: 'Audio', flac: 'Audio', zip: 'Zip archive', rar: 'RAR archive', '7z': '7-Zip archive', iso: 'Disc image', exe: 'Program', msi: 'Installer', lnk: 'Shortcut', url: 'Internet shortcut', js: 'JavaScript', ts: 'TypeScript', py: 'Python', rs: 'Rust', json: 'JSON', html: 'Web page', css: 'Style sheet', dwg: 'AutoCAD drawing', psd: 'Photoshop image', ai: 'Illustrator file' };
const extOf = n => { const i = n.lastIndexOf('.'); return i > 0 ? n.slice(i + 1).toLowerCase() : ''; };
const typeOf = e => e.dir ? (e.link ? 'Folder link' : 'Folder') : KINDS[extOf(e.name)] || (extOf(e.name) ? extOf(e.name).toUpperCase() + ' file' : 'File');

// ---------------------------------------------------------------- tabs and where they are
const params = new URLSearchParams(location.search);
let tabs = [], ti = 0, hidden = false, view = 'list', loadSeq = 0, places = { folders: [], drives: [] };
try { view = localStorage.getItem('xview') || 'list'; hidden = localStorage.getItem('xhidden') === '1'; } catch { /* a fresh profile */ }
const T = () => tabs[ti];
function newTab(path, select = '') { tabs.push({ path, back: [], fwd: [], sel: new Set(), cur: '', anchor: '', sort: { k: 'name', d: 1 }, list: null, find: '', scroll: 0, select }); }
const nameOfPath = p => !p ? 'This PC' : /^[a-z]:\\?$/i.test(p) ? (driveLabel(p) || p.slice(0, 2)) : p.replace(/\\$/, '').split('\\').pop();
const driveLabel = p => { const d = places.drives.find(x => x.name === p.slice(0, 2).toUpperCase()); return d ? `${d.label || 'Local Disk'} (${d.name})` : ''; };
function go(path, select = '') {
  const t = T();
  if (t.path === path && !select) { load(true); return; }
  t.back.push(t.path); t.fwd = []; t.path = path; t.select = select; t.find = ''; $('find').value = ''; t.scroll = 0;
  load(false);
}
function back() { const t = T(); if (!t.back.length) return; t.fwd.push(t.path); const was = t.path; t.path = t.back.pop(); t.select = was.split('\\').pop(); load(false); }
function fwd() { const t = T(); if (!t.fwd.length) return; t.back.push(t.path); t.path = t.fwd.pop(); load(false); }
function up() { const t = T(); if (!t.path) return; const p = t.path.replace(/\\$/, ''); const i = p.lastIndexOf('\\'); go(i < 0 || /^[a-z]:$/i.test(p) ? '' : (i === 2 ? p.slice(0, 3) : p.slice(0, i)), p.split('\\').pop()); }

async function load(keep) {
  const t = T(), my = ++loadSeq;
  let l; try { l = await invoke('fs_list', { path: t.path, hidden }); } catch (e) { l = { path: t.path, entries: [], drives: [], error: String(e) }; }
  if (my !== loadSeq || t !== T()) return;
  if (l.path) t.path = l.path;
  t.list = l;
  if (!keep) { t.sel = new Set(); t.cur = ''; t.anchor = ''; }
  else { const have = new Set(l.entries.map(e => e.name.toLowerCase())); t.sel = new Set([...t.sel].filter(n => have.has(n))); }
  if (t.select) { const k = t.select.toLowerCase(); if (l.entries.some(e => e.name.toLowerCase() === k)) { t.sel = new Set([k]); t.cur = t.anchor = k; reveal = k; } t.select = ''; }
  invoke('fs_watch', { path: t.path }).catch(() => {});
  render(keep);
  if (!keep) $('scroll').scrollTop = t.scroll || 0;
  if (reveal) { scrollToName(reveal); reveal = ''; }
}
let reveal = '';
listen('fs-changed', e => { if (e.payload && T() && e.payload.toLowerCase() === T().path.toLowerCase()) load(true); });

// ---------------------------------------------------------------- what the folder shows
let items = [], index = new Map();
function shown(t) {
  if (!t.list) return [];
  const q = t.find.trim().toLowerCase(), { k, d } = t.sort;
  const cmp = { name: (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }), mtime: (a, b) => a.mtime - b.mtime, type: (a, b) => typeOf(a).localeCompare(typeOf(b)) || a.name.localeCompare(b.name), size: (a, b) => a.size - b.size }[k];
  return t.list.entries.filter(e => !q || e.name.toLowerCase().includes(q)).sort((a, b) => (b.dir - a.dir) || cmp(a, b) * d);
}
const keyOf = e => e.name.toLowerCase();
const pathOf = e => join(T().path, e.name);
const selected = () => items.filter(e => T().sel.has(keyOf(e)));
let cutSet = new Set();

function render(keep) {
  renderTabs(); renderCrumbs(); renderSide(); renderHead(); renderBody(keep); renderStatus(); renderTools();
  invoke('explorer_win', { action: 'title', title: nameOfPath(T().path) }).catch(() => {});
  document.title = nameOfPath(T().path) + ' - Orbis Explorer';
}
function renderTabs() {
  $('tabs').innerHTML = tabs.map((t, i) => `<button type="button" class="xtab${i === ti ? ' on' : ''}" role="tab" aria-selected="${i === ti}" data-tab="${i}" title="${esc(t.path || 'This PC')}"><span>${esc(nameOfPath(t.path))}</span><i data-tabx="${i}" aria-label="Close tab">×</i></button>`).join('')
    + '<button type="button" class="xnewtab" data-newtab title="New tab (Ctrl+T)" aria-label="New tab">+</button>';
}
function renderCrumbs() {
  const t = T(), p = t.path;
  $('back').disabled = !t.back.length; $('fwd').disabled = !t.fwd.length; $('up').disabled = !p;
  const parts = [], segs = p ? p.replace(/\\$/, '').split('\\') : [];
  parts.push(['This PC', '']);
  if (p.startsWith('\\\\')) {
    const root = segs.slice(0, 4).join('\\'); parts.push([root, root]);
    segs.slice(4).forEach((s, i) => parts.push([s, segs.slice(0, 5 + i).join('\\')]));
  } else if (segs.length) {
    parts.push([driveLabel(segs[0]) || segs[0], segs[0] + '\\']);
    segs.slice(1).forEach((s, i) => parts.push([s, segs.slice(0, i + 2).join('\\')]));
  }
  $('crumbs').innerHTML = parts.map(([n, path], i) => `${i ? '<b>›</b>' : ''}<button type="button" data-go="${esc(path)}" dir="auto">${esc(n)}</button>`).join('');
  const c = $('crumbs'); c.scrollLeft = c.scrollWidth;
}
function renderSide() {
  const p = T().path.toLowerCase().replace(/\\$/, '');
  const on = x => x.toLowerCase().replace(/\\$/, '') === p ? ' on' : '';
  const ICON = { Home: '⌂', Desktop: '▭', Documents: '▤', Downloads: '↓', Pictures: '▣', Videos: '▶', Music: '♪' };
  const drive = d => { const u = d.total ? 1 - d.free / d.total : 0; return `<button type="button" class="xplace${on(d.name + '\\')}" data-go="${esc(d.name + '\\')}" data-drop="${esc(d.name + '\\')}" title="${esc(fmt(d.free))} free of ${esc(fmt(d.total))}">${DRIVE(d.kind).replace('width="34" height="26"', 'width="20" height="16"')}<span>${esc(d.label || (d.kind === 'usb' ? 'USB drive' : 'Local Disk'))} (${d.name})</span><span class="xu"><i class="${u > .9 ? 'full' : ''}" style="width:${(u * 100).toFixed(0)}%"></i></span></button>`; };
  $('side').innerHTML = '<h4>PLACES</h4>' + places.folders.map(([n, path]) => `<button type="button" class="xplace${on(path)}" data-go="${esc(path)}" data-drop="${esc(path)}"><b style="width:20px;text-align:center;color:var(--acc);font-weight:400">${ICON[n] || '•'}</b><span>${esc(n)}</span></button>`).join('')
    + `<h4>THIS PC</h4><button type="button" class="xplace${p === '' ? ' on' : ''}" data-go=""><b style="width:20px;text-align:center;color:var(--acc);font-weight:400">◫</b><span>This PC</span></button>` + places.drives.map(drive).join('');
}
function renderHead() {
  const s = T().sort, col = (k, label, r) => `<button type="button" class="${s.k === k ? 'on' : ''}${r ? ' r' : ''}" data-sort="${k}">${label}${s.k === k ? (s.d > 0 ? ' ▲' : ' ▼') : ''}</button>`;
  $('xhead').innerHTML = col('name', 'NAME') + col('mtime', 'CHANGED') + col('type', 'TYPE') + col('size', 'SIZE', true);
}
function renderTools() {
  const n = T().sel.size, inFolder = !!T().path;
  document.querySelectorAll('.xtools [data-act]').forEach(b => {
    const a = b.dataset.act;
    b.disabled = (['cut', 'copy', 'delete'].includes(a) && !n) || (a === 'rename' && n !== 1) || (['newfolder', 'paste'].includes(a) && !inFolder);
  });
  $('hidbtn').setAttribute('aria-pressed', String(hidden));
  document.querySelectorAll('[data-view]').forEach(b => b.classList.toggle('on', b.dataset.view === view));
}
function renderStatus() {
  const t = T();
  if (!t.path) { $('stat').textContent = `${places.drives.length} drives`; $('stat2').textContent = ''; return; }
  const sel = selected(), files = sel.filter(e => !e.dir), size = files.reduce((s, e) => s + e.size, 0);
  $('stat').textContent = `${items.length.toLocaleString()} item${items.length === 1 ? '' : 's'}${t.find ? ' found' : ''}` + (sel.length ? ` · ${sel.length} selected${files.length ? ' · ' + fmt(size) : ''}` : '');
  const d = places.drives.find(x => x.name === t.path.slice(0, 2).toUpperCase());
  $('stat2').textContent = d ? `${fmt(d.free)} free on ${d.name}` : '';
}

// the files themselves: only the rows in sight are drawn, so a folder of 50,000 files scrolls smoothly
const ROW = 30, TILE = 136;
let cols = 1;
function renderBody() {
  const t = T(), pane = $('pane'), msg = $('msg');
  pane.classList.toggle('grid', view === 'grid' && !!t.path);
  msg.hidden = true;
  if (!t.path) {   // This PC: the drives as cards
    items = []; index = new Map();
    $('space').style.height = 'auto'; $('rows').style.top = '0';
    $('rows').innerHTML = `<div class="xdrives">${places.drives.map(d => { const u = d.total ? 1 - d.free / d.total : 0; return `<button type="button" class="xdrive" data-go="${esc(d.name + '\\')}" data-drop="${esc(d.name + '\\')}">${DRIVE(d.kind)}<b dir="auto">${esc(d.label || (d.kind === 'usb' ? 'USB drive' : 'Local Disk'))} (${d.name})</b><span class="xu"><i class="${u > .9 ? 'full' : ''}" style="width:${(u * 100).toFixed(1)}%"></i></span><small>${fmt(d.free)} free of ${fmt(d.total)}</small></button>`; }).join('')}</div>`;
    $('xhead').style.display = 'none';
    return;
  }
  $('xhead').style.display = '';
  items = shown(t); index = new Map(items.map((e, i) => [keyOf(e), i]));
  if (t.list && t.list.error) { msg.innerHTML = `<b>CAN'T OPEN</b>${esc(t.list.error)}`; msg.hidden = false; }
  else if (!items.length) { msg.innerHTML = t.find ? `<b>NOTHING HERE</b>No name in this folder has “${esc(t.find)}”` : '<b>EMPTY</b>This folder is empty'; msg.hidden = false; }
  if (view === 'grid') {
    cols = Math.max(1, Math.floor(($('scroll').clientWidth - 20) / 124));
    $('rows').style.setProperty('--cols', cols);
    $('space').style.height = (Math.ceil(items.length / cols) * TILE + 16) + 'px';
  } else $('space').style.height = (items.length * ROW + 8) + 'px';
  paint();
}
function paint() {
  const t = T(); if (!t.path) return;
  const sc = $('scroll'), top = sc.scrollTop, h = sc.clientHeight;
  let from, to;
  if (view === 'grid') {
    const r0 = Math.max(0, Math.floor(top / TILE) - 2), r1 = Math.ceil((top + h) / TILE) + 2;
    from = r0 * cols; to = Math.min(items.length, r1 * cols);
    $('rows').style.top = (r0 * TILE) + 'px';
  } else {
    from = Math.max(0, Math.floor(top / ROW) - 12); to = Math.min(items.length, Math.ceil((top + h) / ROW) + 12);
    $('rows').style.top = (from * ROW + 4) + 'px';
  }
  let html = '';
  for (let i = from; i < to; i++) html += view === 'grid' ? tileHtml(items[i], i) : rowHtml(items[i], i);
  $('rows').innerHTML = html;
  if (renaming) startRename(renaming, true);
}
const cls = e => { const t = T(), k = keyOf(e); return (t.sel.has(k) ? ' sel' : '') + (t.cur === k ? ' cur' : '') + (cutSet.has(pathOf(e).toLowerCase()) ? ' cut' : '') + (e.hidden ? ' hid' : ''); };
const iconOf = (e, s) => e.dir && !e.link ? FOLDER : `<img src="${thumb(pathOf(e), s)}" alt="" loading="lazy" decoding="async">`;
function rowHtml(e, i) {
  return `<div class="xrow${cls(e)}" data-i="${i}"${e.dir ? ` data-drop="${esc(pathOf(e))}"` : ''}><span class="xn">${iconOf(e, 32)}<span dir="auto">${esc(e.name)}</span></span><span class="xd">${day(e.mtime)}</span><span class="xt">${esc(typeOf(e))}</span><span class="xs">${e.dir ? '' : fmt(e.size)}</span></div>`;
}
function tileHtml(e, i) {
  return `<div class="xtile${cls(e)}" data-i="${i}"${e.dir ? ` data-drop="${esc(pathOf(e))}"` : ''} title="${esc(e.name)}${e.dir ? '' : ' · ' + fmt(e.size)}"><span class="xi">${iconOf(e, 160)}</span><span dir="auto">${esc(e.name)}</span></div>`;
}
// a file Windows can't picture: the plain file sign
$('rows').addEventListener('error', e => { if (e.target.tagName === 'IMG') e.target.outerHTML = FILE; }, true);
let paintRaf = 0;
$('scroll').addEventListener('scroll', () => { cancelAnimationFrame(paintRaf); paintRaf = requestAnimationFrame(paint); T().scroll = $('scroll').scrollTop; });
new ResizeObserver(() => { if (T()) renderBody(); }).observe($('scroll'));
function scrollToName(k) {
  const i = index.get(k); if (i == null) return;
  const sc = $('scroll'), y = view === 'grid' ? Math.floor(i / cols) * TILE : i * ROW, h = view === 'grid' ? TILE : ROW;
  if (y < sc.scrollTop) sc.scrollTop = y; else if (y + h > sc.scrollTop + sc.clientHeight) sc.scrollTop = y + h - sc.clientHeight + 8;
  paint();
}
function refreshMarks() { paint(); renderStatus(); renderTools(); }

// ---------------------------------------------------------------- choosing and opening
function pick(i, how) {
  const t = T(), e = items[i]; if (!e) return;
  const k = keyOf(e);
  if (how === 'toggle') { if (t.sel.has(k)) t.sel.delete(k); else t.sel.add(k); t.anchor = k; }
  else if (how === 'range') {
    const a = index.has(t.anchor) ? index.get(t.anchor) : i, [lo, hi] = a < i ? [a, i] : [i, a];
    t.sel = new Set(items.slice(lo, hi + 1).map(keyOf));
  } else { t.sel = new Set([k]); t.anchor = k; }
  t.cur = k; refreshMarks();
}
function openItems(list) {
  const t = T(); if (!list.length) return;
  const dirs = list.filter(e => e.dir), files = list.filter(e => !e.dir);
  if (dirs.length) { go(pathOf(dirs[0])); dirs.slice(1).forEach(d => { newTab(join(t.path, d.name)); }); renderTabs(); }
  if (files.length) invoke('fs_open', { paths: files.map(pathOf) }).catch(e => toast(String(e)));
}
function move(step, extend) {
  const t = T(); if (!items.length) return;
  const at = index.has(t.cur) ? index.get(t.cur) : -1, i = Math.max(0, Math.min(items.length - 1, at < 0 ? 0 : at + step));
  pick(i, extend ? 'range' : 'one'); scrollToName(keyOf(items[i]));
}

// ---------------------------------------------------------------- doing things (through Windows)
async function op(kind, list, dest = '', name = '') {
  try { return await invoke('fs_op', { op: kind, items: list, dest, name }); }
  catch (e) { if (String(e) !== 'Cancelled') toast(String(e)); return null; }
}
async function act(a, e) {
  const t = T(), sel = selected(), paths = sel.map(pathOf);
  if (a === 'copy' || a === 'cut') {
    if (!paths.length) return;
    await invoke('fs_clip_set', { paths, cut: a === 'cut' }).catch(err => toast(String(err)));
    cutSet = new Set(a === 'cut' ? paths.map(p => p.toLowerCase()) : []);
    toast(`${a === 'cut' ? 'Cut' : 'Copied'} ${paths.length} item${paths.length === 1 ? '' : 's'}`); refreshMarks();
  } else if (a === 'paste') {
    if (!t.path) return;
    const c = await invoke('fs_clip_get').catch(() => ({ paths: [] }));
    if (!c.paths.length) { toast('Nothing to paste: copy some files first (here or in Explorer)'); return; }
    if (await op(c.cut ? 'move' : 'copy', c.paths, t.path) != null && c.cut) { invoke('fs_clip_set', { paths: [], cut: false }); cutSet = new Set(); }
    load(true);
  } else if (a === 'delete') {
    if (!paths.length) return;
    await op(e && e.shiftKey ? 'delete' : 'recycle', paths); load(true);
  } else if (a === 'rename') {
    if (sel.length === 1) startRename(keyOf(sel[0]));
  } else if (a === 'newfolder') {
    if (!t.path) return;
    const made = await op('newfolder', [], t.path, '');
    if (made) { await load(true); t.sel = new Set([made.toLowerCase()]); t.cur = t.anchor = made.toLowerCase(); scrollToName(t.cur); startRename(t.cur); }
  } else if (a === 'hidden') { hidden = !hidden; try { localStorage.setItem('xhidden', hidden ? '1' : '0'); } catch { /* fine */ } load(true); }
}
document.querySelector('.xtools').addEventListener('click', e => { const b = e.target.closest('[data-act]'); if (b && !b.disabled) act(b.dataset.act, e); const v = e.target.closest('[data-view]'); if (v) setView(v.dataset.view); });
function setView(v) { view = v; try { localStorage.setItem('xview', v); } catch { /* fine */ } renderBody(); renderTools(); scrollToName(T().cur); }

// renaming in place (Windows' own rename needs Explorer's view): the name without its extension selected first
// a redraw (scrolling, the folder changing) makes a new box with what was typed so far, at the same caret
let renaming = '', renameVal = null, renameBox = null;
function startRename(k, again) {
  const i = index.get(k); if (i == null) { renaming = ''; return; }
  const el = $('rows').querySelector(`[data-i="${i}"] span[dir]`); if (!el) { renaming = k; return; }
  const e = items[i], inp = document.createElement('input');
  if (!again || renaming !== k) renameVal = null;
  renaming = k; renameBox = inp;
  inp.className = 'xren'; inp.value = renameVal ?? e.name; inp.spellcheck = false; inp.dir = 'auto';
  el.replaceWith(inp); inp.focus();
  if (renameVal == null) { const dot = e.dir ? -1 : e.name.lastIndexOf('.'); inp.setSelectionRange(0, dot > 0 ? dot : e.name.length); }
  inp.addEventListener('input', () => renameVal = inp.value);
  let done = false;
  const finish = async ok => {
    if (done || renameBox !== inp) return; done = true; renaming = ''; renameVal = null; renameBox = null;
    const v = inp.value.trim();
    if (ok && v && v !== e.name) {
      const r = await op('rename', [pathOf(e)], '', v);
      if (r) { T().sel = new Set([v.toLowerCase()]); T().cur = T().anchor = v.toLowerCase(); }
      await load(true);
    } else paint();
    $('pane').focus();
  };
  inp.addEventListener('keydown', ev => { ev.stopPropagation(); if (ev.key === 'Enter') finish(true); if (ev.key === 'Escape') finish(false); });
  inp.addEventListener('blur', () => { if (inp.isConnected) finish(true); });
  inp.addEventListener('pointerdown', ev => ev.stopPropagation());
}

// ---------------------------------------------------------------- the right-click menu
// Windows' own menu, read entry by entry (Open with, Send to, 7-Zip, WinRAR, Git, Defender... all there) and
// drawn here in Orbis's colours. The menu appears where you clicked at once, its entries fill in as soon as
// Windows has them (the programs that add entries are woken when the window opens, so that is quick), and it
// closes on Esc, a click elsewhere or leaving the window. Arrows, Enter, Right/Left (submenus) and an entry's
// underlined letter work as in Windows. For the folder's empty space, View / Sort by / Group by / Refresh are
// Orbis's own (Windows' ones act on Explorer's own view, which isn't here).
const MI = {
  open: '<path d="M2.5 4.5h4l1.4 1.5h5.6v6.5H2.5z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/>',
  cut: '<circle cx="4.5" cy="11.5" r="2" fill="none" stroke="currentColor" stroke-width="1.2"/><circle cx="11.5" cy="11.5" r="2" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M5.8 10 12 2.5M10.2 10 4 2.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>',
  copy: '<rect x="5" y="5" width="8.5" height="9" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M3 11V3a1.5 1.5 0 0 1 1.5-1.5H10" fill="none" stroke="currentColor" stroke-width="1.2"/>',
  paste: '<rect x="3" y="3" width="10" height="11.5" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M6 3V1.8h4V3" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M5.5 7.5h5M5.5 10h5" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/>',
  delete: '<path d="M3 4.5h10M6.2 4.5V3h3.6v1.5M4.3 4.5l.7 9.5h6l.7-9.5" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" stroke-linecap="round"/>',
  rename: '<path d="M2.5 13.5h3l7-7-3-3-7 7z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M8.5 4.5l3 3" stroke="currentColor" stroke-width="1.2"/>',
  properties: '<path d="M8 2.2v1.6M8 12.2v1.6M2.2 8h1.6M12.2 8h1.6M3.9 3.9l1.1 1.1M11 11l1.1 1.1M3.9 12.1 5 11M11 5l1.1-1.1" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/><circle cx="8" cy="8" r="2.6" fill="none" stroke="currentColor" stroke-width="1.2"/>',
  link: '<path d="M6.5 9.5 9.5 6.5M7 4.5l1.3-1.3a2.6 2.6 0 0 1 3.7 3.7L10.7 8.2M9 11.5l-1.3 1.3a2.6 2.6 0 0 1-3.7-3.7l1.3-1.3" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>',
  pin: '<path d="M6 1.8h4l-.6 4.4 2.4 2.3H4.2l2.4-2.3zM8 8.5v6" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" stroke-linecap="round"/>',
  path: '<path d="M3 4h10M3 8h10M3 12h6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>',
  send: '<path d="M2.5 8h9M8.5 4.5 12 8l-3.5 3.5" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/>',
  with: '<rect x="2.5" y="2.5" width="11" height="11" rx="2" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M6 8h4M8 6v4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>',
  share: '<circle cx="4" cy="8" r="1.8" fill="none" stroke="currentColor" stroke-width="1.2"/><circle cx="12" cy="4" r="1.8" fill="none" stroke="currentColor" stroke-width="1.2"/><circle cx="12" cy="12" r="1.8" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="m5.6 7.2 4.8-2.4M5.6 8.8l4.8 2.4" stroke="currentColor" stroke-width="1.1"/>',
  newi: '<path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>',
  view: '<rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" fill="none" stroke="currentColor" stroke-width="1.2"/><rect x="9" y="2.5" width="4.5" height="4.5" rx="1" fill="none" stroke="currentColor" stroke-width="1.2"/><rect x="2.5" y="9" width="4.5" height="4.5" rx="1" fill="none" stroke="currentColor" stroke-width="1.2"/><rect x="9" y="9" width="4.5" height="4.5" rx="1" fill="none" stroke="currentColor" stroke-width="1.2"/>',
  sort: '<path d="M5 2.5v11M2.5 11 5 13.5 7.5 11M11 13.5v-11M8.5 5 11 2.5 13.5 5" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/>',
  refresh: '<path d="M12.8 6.2A5 5 0 1 0 13 9.5M13 2.8v3.6H9.4" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/>',
  eye: '<path d="M1.8 8S4.2 3.8 8 3.8 14.2 8 14.2 8 11.8 12.2 8 12.2 1.8 8 1.8 8z" fill="none" stroke="currentColor" stroke-width="1.2"/><circle cx="8" cy="8" r="1.9" fill="none" stroke="currentColor" stroke-width="1.2"/>',
  check: '<path d="m3.5 8.2 3 3 6-6.4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>',
  eject: '<path d="M8 3 13 9H3zM3 12h10" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/>',
};
const mIco = k => `<svg viewBox="0 0 16 16" aria-hidden="true">${MI[k]}</svg>`;
// Windows' entries that have no picture get one of these, by their command name or their words
const VERB_ICON = { open: 'open', opennewwindow: 'open', opennewtab: 'open', explore: 'open', cut: 'cut', copy: 'copy', paste: 'paste', pastelink: 'link', delete: 'delete', rename: 'rename', properties: 'properties', link: 'link', pintohome: 'pin', copyaspath: 'path', eject: 'eject', Windows_Share: 'share' };
const TEXT_ICON = [[/^send to$/i, 'send'], [/^open with/i, 'with'], [/^new$/i, 'newi'], [/^(give access|share)/i, 'share'], [/^pin to/i, 'pin'], [/^copy as path/i, 'path'], [/^eject/i, 'eject']];
const mIconOf = it => {
  if (it.icon) return `<img src="${it.icon}" alt="">`;
  const k = VERB_ICON[it.verb] || (TEXT_ICON.find(([r]) => r.test(it.text.replace(/&/g, ''))) || [])[1];
  return k ? mIco(k) : '';
};
// "&Open" -> the words with the access letter underlined (and the letter itself); "Copy\tCtrl+C" -> a shortcut on the right
function mLabel(text) {
  const [main, keys] = text.split('\t');
  let key = '', out = '';
  for (let i = 0; i < main.length; i++) {
    const c = main[i];
    if (c === '&' && main[i + 1] === '&') { out += '&amp;'; i++; }
    else if (c === '&' && i + 1 < main.length) { key = key || main[i + 1].toLowerCase(); out += `<u>${esc(main[i + 1])}</u>`; i++; }
    else out += esc(c);
  }
  return { html: out, key, keys: keys || '' };
}
let xm = null;
// the right button going down starts reading the menu; it shows when the button comes up (a head start)
let mPre = null;
function mPrefetch(paths, shift) {
  const t = T(); if (!t.path && !paths.length) return;
  const key = JSON.stringify([paths, t.path, shift]);
  mPre = { key, at: Date.now(), p: invoke('fs_menu_items', { paths, folder: t.path, extended: shift }) };
  mPre.p.catch(() => {});
}                                   // the menu open now: { token, paths, levels: [el...] }
const OWN_VIEW = /^(view|sort by|group by|refresh|customi[sz]e this folder\.*)$/i;
function ownItems(paths) {
  if (paths.length) return [];
  return [
    { own: 'view', text: 'View', sub: [{ own: 'v:list', text: 'List', on: view === 'list' }, { own: 'v:grid', text: 'Icons', on: view === 'grid' }] },
    { own: 'sort', text: 'Sort by', sub: [['name', 'Name'], ['mtime', 'Date modified'], ['type', 'Type'], ['size', 'Size']].map(([k, n]) => ({ own: 's:' + k, text: n, on: T().sort.k === k })) },
    { own: 'hidden', text: 'Show hidden items', on: hidden },
    { own: 'refresh', text: 'Refresh' },
    { sep: true },
  ];
}
function mItemHtml(it, i) {
  if (it.sep) return '<i class="xmsep"></i>';
  const l = mLabel(it.text), ic = it.own ? (it.on != null && !it.sub ? (it.on ? mIco('check') : '') : mIco({ view: 'view', sort: 'sort', hidden: 'eye', refresh: 'refresh' }[it.own] || 'view')) : mIconOf(it);
  return `<button type="button" class="xmi${it.bold ? ' def' : ''}${it.sub ? ' has' : ''}" data-mi="${i}"${it.off ? ' disabled' : ''}${l.key ? ` data-key="${esc(l.key)}"` : ''}><i class="xmic">${ic}</i><span>${l.html}</span>${l.keys ? `<small>${esc(l.keys)}</small>` : ''}${it.sub ? '<b class="xmarr">›</b>' : ''}</button>`;
}
function mLevel(list, x, y, depth, from) {
  const el = document.createElement('div');
  el.className = 'xmenu'; el.setAttribute('role', 'menu');
  el.innerHTML = list.map(mItemHtml).join('');
  el._list = list; el._depth = depth;
  document.body.appendChild(el);
  // keep it on the screen: flip left of the parent (or the pointer) and up when it would run off
  const w = el.offsetWidth, h = el.offsetHeight;
  let left = x, top = y;
  if (left + w > innerWidth - 6) left = from ? from.left - w + 4 : Math.max(6, x - w);
  if (top + h > innerHeight - 6) top = Math.max(6, (from ? from.bottom : y) - h);
  el.style.left = left + 'px'; el.style.top = top + 'px';
  return el;
}
function mClose() {
  if (!xm) return;
  xm.levels.forEach(l => l.remove()); clearTimeout(xm.subT); xm = null;
}
function mTrim(depth) { while (xm && xm.levels.length > depth + 1) xm.levels.pop().remove(); }
function mOpenSub(btn) {
  const lv = btn.closest('.xmenu'), d = lv._depth, it = lv._list[+btn.dataset.mi];
  if (!it || !it.sub) return;
  if (xm.levels[d + 1] && xm.levels[d + 1]._from === btn) return;
  mTrim(d);
  const r = btn.getBoundingClientRect();
  const sub = mLevel(it.sub, r.right - 4, r.top - 5, d + 1, r);
  sub._from = btn; xm.levels.push(sub);
  lv.querySelectorAll('.xmi.open').forEach(b => b.classList.remove('open')); btn.classList.add('open');
}
const mIsDir = p => /^[a-z]:\\?$/i.test(p) || places.folders.some(f => f[1].toLowerCase() === p.toLowerCase()) || items.some(e => e.dir && pathOf(e).toLowerCase() === p.toLowerCase());
async function mRun(it) {
  const m = xm; mClose();
  if (!m || !it) return;
  if (it.own) {
    if (it.own.startsWith('v:')) setView(it.own.slice(2));
    else if (it.own.startsWith('s:')) { const k = it.own.slice(2), t = T(); t.sort = { k, d: t.sort.k === k ? -t.sort.d : (k === 'name' || k === 'type' ? 1 : -1) }; render(true); }
    else if (it.own === 'hidden') act('hidden');
    else if (it.own === 'refresh') load(true);
    return;
  }
  // a folder or drive opens here (Windows would open its own Explorer), several in new tabs
  const dirs = m.paths.length && m.paths.every(mIsDir);
  if (dirs && (it.verb === 'open' || it.verb === 'explore')) { if (m.paths.length === 1) go(m.paths[0]); else { m.paths.forEach(p => newTab(p)); switchTab(tabs.length - 1); renderTabs(); } return; }
  if (dirs && it.verb === 'opennewwindow') { m.paths.forEach(p => invoke('explorer_open', { path: p }).catch(e => toast(String(e)))); return; }
  // Copy and Cut are Orbis's own (the same as Ctrl+C / Ctrl+X): Windows' own, run from here, leaves the clipboard empty
  if ((it.verb === 'copy' || it.verb === 'cut') && m.paths.length) {
    await invoke('fs_clip_set', { paths: m.paths, cut: it.verb === 'cut' }).catch(e => toast(String(e)));
    cutSet = new Set(it.verb === 'cut' ? m.paths.map(p => p.toLowerCase()) : []); refreshMarks();
    toast(`${it.verb === 'cut' ? 'Cut' : 'Copied'} ${m.paths.length} item${m.paths.length === 1 ? '' : 's'}`);
    return;
  }
  let verb = '';
  try { verb = await invoke('fs_menu_run', { token: m.token, id: it.id }); } catch (e) { toast(String(e)); return; }
  if (verb === 'rename' && m.paths.length === 1) startRename(m.paths[0].replace(/\\$/, '').split('\\').pop().toLowerCase());
  else if (verb === 'cut' || verb === 'copy') { cutSet = new Set(verb === 'cut' ? m.paths.map(p => p.toLowerCase()) : []); refreshMarks(); }
  else setTimeout(() => load(true), 400);
}
// Windows' right-click menu, for the selection or the folder's empty space (Shift: the extended one)
async function menu(paths, ev) {
  const t = T(); if (!t.path && !paths.length) return;
  mClose();
  const x = ev.clientX, y = ev.clientY, me = xm = { token: 0, paths, levels: [], subT: 0 };
  const own = ownItems(paths);
  // at once: Orbis's own entries and a line saying the rest is coming (rarely seen: it takes a moment)
  me.levels.push(mLevel([...own, { text: 'Loading…', off: true }], x, y, 0));
  let r;
  const key = JSON.stringify([paths, t.path, ev.shiftKey]), pre = mPre && mPre.key === key && Date.now() - mPre.at < 3000 ? mPre.p : null;
  mPre = null;
  try { r = await (pre || invoke('fs_menu_items', { paths, folder: t.path, extended: ev.shiftKey })); }
  catch (e) { if (xm === me) { mClose(); toast(String(e)); } return; }
  if (xm !== me) return;                          // closed (or another opened) meanwhile
  me.token = r.token;
  const drives = paths.some(p => /^[a-z]:\\?$/i.test(p));   // a drive's name is changed in its Properties, not here
  let list = r.items.filter(i => !(paths.length === 0 && OWN_VIEW.test(i.text.replace(/&/g, '').split('\t')[0].trim())) && !(drives && i.verb === 'rename'));
  while (list.length && list[0].sep) list.shift();
  list = [...own, ...list];
  while (list.length && list[list.length - 1].sep) list.pop();
  me.levels.forEach(l => l.remove());
  me.levels = [mLevel(list, x, y, 0)];
}
document.addEventListener('pointerover', e => {
  if (!xm) return;
  const b = e.target.closest('.xmenu .xmi'); if (!b) return;
  const lv = b.closest('.xmenu');
  lv.querySelectorAll('.xmi.hot').forEach(x => x.classList.remove('hot')); b.classList.add('hot');
  clearTimeout(xm.subT);
  xm.subT = setTimeout(() => { if (!xm) return; if (b.classList.contains('has') && !b.disabled) mOpenSub(b); else mTrim(lv._depth); }, 160);
});
document.addEventListener('click', e => {
  if (!xm) return;
  const b = e.target.closest('.xmenu .xmi'); if (!b || b.disabled) return;
  const lv = b.closest('.xmenu'), it = lv._list[+b.dataset.mi];
  if (it.sub) { clearTimeout(xm.subT); mOpenSub(b); return; }
  mRun(it);
}, true);
addEventListener('pointerdown', e => { if (xm && !e.target.closest('.xmenu')) mClose(); }, true);
addEventListener('blur', mClose);
addEventListener('resize', mClose);
// the keys while the menu is open: they go to it, not to the files behind it
addEventListener('keydown', e => {
  if (!xm) return;
  e.preventDefault(); e.stopImmediatePropagation();
  const lv = xm.levels[xm.levels.length - 1], bs = [...lv.querySelectorAll('.xmi:not([disabled])')];
  const cur = lv.querySelector('.xmi.hot'), i = bs.indexOf(cur);
  const hot = b => { if (!b) return; lv.querySelectorAll('.xmi.hot').forEach(x => x.classList.remove('hot')); b.classList.add('hot'); b.scrollIntoView({ block: 'nearest' }); };
  if (e.key === 'Escape') { if (xm.levels.length > 1) { mTrim(xm.levels.length - 2); } else mClose(); }
  else if (e.key === 'ArrowDown') hot(bs[(i + 1) % bs.length]);
  else if (e.key === 'ArrowUp') hot(bs[(i <= 0 ? bs.length : i) - 1]);
  else if (e.key === 'ArrowRight' && cur && cur.classList.contains('has')) { mOpenSub(cur); const s = xm.levels[xm.levels.length - 1]; const f = s.querySelector('.xmi:not([disabled])'); if (f) f.classList.add('hot'); }
  else if (e.key === 'ArrowLeft' && xm.levels.length > 1) mTrim(xm.levels.length - 2);
  else if (e.key === 'Enter' && cur) cur.click();
  else if (e.key.length === 1) {
    const k = e.key.toLowerCase(), hits = bs.filter(b => b.dataset.key === k);
    if (hits.length === 1) hits[0].click(); else if (hits.length) hot(hits[(hits.indexOf(cur) + 1) % hits.length]);
  }
}, true);
// warm up: the programs that add entries to the menu load once, now, rather than on the first right-click
setTimeout(() => { if (T() && T().path) invoke('fs_menu_items', { paths: [], folder: T().path, extended: false }).catch(() => {}); }, 1500);

// ---------------------------------------------------------------- the mouse: choose, open, drag, rubber band
let press = null, dragging = null, rubber = null;
const rowAt = el => { const r = el && el.closest('[data-i]'); return r ? +r.dataset.i : -1; };
$('scroll').addEventListener('pointerdown', e => {
  if (e.button !== 0 || e.target.closest('.xren')) return;
  $('pane').focus({ preventScroll: true });
  const t = T();
  const drv = e.target.closest('.xdrive'); if (drv) return;
  const i = rowAt(e.target);
  if (i < 0) {   // empty space: a rubber band
    if (!e.ctrlKey) { t.sel = new Set(); t.cur = ''; refreshMarks(); }
    const box = $('space').getBoundingClientRect();
    rubber = { x0: e.clientX - box.left, y0: e.clientY - box.top, base: new Set(t.sel), el: null };
    $('scroll').setPointerCapture(e.pointerId);
    return;
  }
  const k = keyOf(items[i]);
  if (e.ctrlKey) pick(i, 'toggle');
  else if (e.shiftKey) pick(i, 'range');
  else if (!t.sel.has(k)) pick(i, 'one');
  press = { x: e.clientX, y: e.clientY, i, k, id: e.pointerId, solo: !e.ctrlKey && !e.shiftKey };
});
$('scroll').addEventListener('pointermove', e => {
  if (rubber) { rubberTo(e); return; }
  if (!press) return;
  if (!dragging && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 6) {
    const sel = selected(); if (!sel.length) { press = null; return; }
    dragging = { paths: sel.map(pathOf), names: sel.map(x => x.name), target: null };
    $('scroll').setPointerCapture(press.id);
  }
  if (dragging) dragOver(e);
});
// the browser's own drag (of a row's text or picture) would take the press over and cancel this one
$('scroll').addEventListener('dragstart', e => e.preventDefault());
$('scroll').addEventListener('pointercancel', () => { if (rubber) { if (rubber.el) rubber.el.remove(); rubber = null; } if (dragging || press) endDrag(); });
$('scroll').addEventListener('pointerup', e => {
  if (rubber) { if (rubber.el) rubber.el.remove(); rubber = null; return; }
  if (dragging) { dropHere(e); return; }
  if (press && press.solo) { const k = press.k; if (T().sel.size > 1 && T().sel.has(k)) pick(press.i, 'one'); }
  press = null;
});
$('scroll').addEventListener('dblclick', e => {
  const d = e.target.closest('.xdrive'); if (d) return;
  const i = rowAt(e.target); if (i >= 0 && !e.target.closest('.xren')) openItems([items[i]]);
});
$('scroll').addEventListener('pointerdown', e => {
  if (e.button !== 2) return;
  const drv = e.target.closest('.xdrive'); if (drv) { mPrefetch([drv.dataset.go], e.shiftKey); return; }
  const i = rowAt(e.target), t = T();
  if (i < 0) { mPrefetch([], e.shiftKey); return; }
  const sel = t.sel.has(keyOf(items[i])) ? selected().map(pathOf) : [pathOf(items[i])];
  mPrefetch(sel, e.shiftKey);
});
$('side').addEventListener('pointerdown', e => { const g = e.button === 2 && e.target.closest('[data-go]'); if (g && g.dataset.go) mPrefetch([g.dataset.go], e.shiftKey); });
$('scroll').addEventListener('contextmenu', e => {
  e.preventDefault();
  const drv = e.target.closest('.xdrive'); if (drv) { menu([drv.dataset.go], e); return; }   // a drive on This PC
  const i = rowAt(e.target);
  if (i >= 0) { if (!T().sel.has(keyOf(items[i]))) pick(i, 'one'); menu(selected().map(pathOf), e); }
  else { T().sel = new Set(); refreshMarks(); menu([], e); }
});
function rubberTo(e) {
  const t = T(), box = $('space').getBoundingClientRect(), x = e.clientX - box.left, y = e.clientY - box.top;
  if (!rubber.el) { if (Math.hypot(x - rubber.x0, y - rubber.y0) < 4) return; rubber.el = document.createElement('div'); rubber.el.className = 'xrubber'; $('space').appendChild(rubber.el); }
  const [l, r] = [Math.min(x, rubber.x0), Math.max(x, rubber.x0)], [tp, bt] = [Math.min(y, rubber.y0), Math.max(y, rubber.y0)];
  Object.assign(rubber.el.style, { left: l + 'px', top: tp + 'px', width: (r - l) + 'px', height: (bt - tp) + 'px' });
  const sel = new Set(rubber.base), W = $('space').clientWidth;
  if (view === 'grid') {
    const tw = (W - 20 - (cols - 1) * 4) / cols;
    items.forEach((it, i) => { const cx = 10 + (i % cols) * (tw + 4), cy = 8 + Math.floor(i / cols) * TILE; if (cx < r && cx + tw > l && cy < bt && cy + TILE - 4 > tp) sel.add(keyOf(it)); });
  } else {
    const a = Math.max(0, Math.floor((tp - 4) / ROW)), b = Math.min(items.length - 1, Math.floor((bt - 4) / ROW));
    for (let i = a; i <= b; i++) sel.add(keyOf(items[i]));
  }
  t.sel = sel; refreshMarks();
  const sc = $('scroll'), sr = sc.getBoundingClientRect();   // keep going past the edge: scroll
  if (e.clientY > sr.bottom - 20) sc.scrollTop += 18; else if (e.clientY < sr.top + 20) sc.scrollTop -= 18;
}

// dragging files: onto a folder (a row, a place, a drive) moves them there on the same drive and copies them
// to another (Ctrl copies, Shift moves), as Explorer does; out of the window, Windows takes the drag over
const defaultOp = (paths, dest, e) => e.ctrlKey ? 'copy' : e.shiftKey ? 'move' : paths.every(p => driveOf(p) === driveOf(dest)) ? 'move' : 'copy';
function targetAt(x, y) {
  const el = document.elementFromPoint(x, y), d = el && el.closest('[data-drop]');
  return d ? d.dataset.drop : null;
}
function dragOver(e) {
  const out = e.clientX < 2 || e.clientY < 2 || e.clientX > innerWidth - 3 || e.clientY > innerHeight - 3;
  if (out) {   // to another app or Explorer: a real Windows drag from here on
    const paths = dragging.paths; endDrag();
    invoke('drag_out', { paths }).catch(err => toast(String(err)));
    return;
  }
  document.querySelectorAll('.drop').forEach(x => x.classList.remove('drop'));
  let dest = targetAt(e.clientX, e.clientY);
  if (dest && dragging.paths.some(p => p.toLowerCase() === dest.toLowerCase())) dest = null;
  if (dest) document.querySelectorAll('[data-drop]').forEach(x => { if (x.dataset.drop === dest) x.classList.add('drop'); });
  dragging.target = dest;
  const g = $('ghost'), n = dragging.paths.length;
  g.innerHTML = `${esc(n === 1 ? dragging.names[0] : n + ' items')}${dest ? `<small>${defaultOp(dragging.paths, dest, e) === 'copy' ? 'Copy' : 'Move'} to ${esc(nameOfPath(dest))}</small>` : ''}`;
  g.style.left = (e.clientX + 14) + 'px'; g.style.top = (e.clientY + 12) + 'px'; g.hidden = false;
}
async function dropHere(e) {
  const d = dragging; endDrag();
  if (d && d.target) { await op(defaultOp(d.paths, d.target, e), d.paths, d.target); load(true); }
}
function endDrag() { dragging = null; press = null; $('ghost').hidden = true; document.querySelectorAll('.drop').forEach(x => x.classList.remove('drop')); }
// files dropped in from Explorer, the desktop or any app: into the folder under them, else this one
try {
  window.__TAURI__.webview.getCurrentWebview().onDragDropEvent(ev => {
    const p = ev.payload, dpr = devicePixelRatio || 1;
    document.querySelectorAll('.drop').forEach(x => x.classList.remove('drop'));
    if (p.type === 'over' || p.type === 'enter') {
      const at = p.position && targetAt(p.position.x / dpr, p.position.y / dpr);
      if (at) document.querySelectorAll('[data-drop]').forEach(x => { if (x.dataset.drop === at) x.classList.add('drop'); });
    } else if (p.type === 'drop' && p.paths && p.paths.length) {
      const dest = (p.position && targetAt(p.position.x / dpr, p.position.y / dpr)) || T().path;
      if (!dest) { toast('Open a folder to drop files into'); return; }
      op(defaultOp(p.paths, dest, {}), p.paths, dest).then(() => load(true));
    }
  });
} catch { /* an older Tauri: no file drops */ }

// ---------------------------------------------------------------- bars: tabs, address, places, columns
$('tabs').addEventListener('click', e => {
  const x = e.target.closest('[data-tabx]'); if (x) { closeTab(+x.dataset.tabx); return; }
  if (e.target.closest('[data-newtab]')) { newTab(T().path); switchTab(tabs.length - 1); return; }
  const b = e.target.closest('[data-tab]'); if (b) switchTab(+b.dataset.tab);
});
$('tabs').addEventListener('auxclick', e => { const b = e.target.closest('[data-tab]'); if (b && e.button === 1) closeTab(+b.dataset.tab); });
function switchTab(i) { T().scroll = $('scroll').scrollTop; ti = i; $('find').value = T().find; if (T().list) { render(); $('scroll').scrollTop = T().scroll; invoke('fs_watch', { path: T().path }); } else load(false); }
function closeTab(i) {
  if (tabs.length === 1) { invoke('explorer_win', { action: 'close' }); return; }
  tabs.splice(i, 1); if (ti >= tabs.length) ti = tabs.length - 1; else if (i < ti) ti--;
  switchTab(ti);
}
document.addEventListener('click', e => {
  const g = e.target.closest('[data-go]'); if (g && !e.target.closest('#rows .xrow')) { if (e.ctrlKey || e.button === 1) { newTab(g.dataset.go); renderTabs(); } else go(g.dataset.go); }
  const w = e.target.closest('[data-win]'); if (w) invoke('explorer_win', { action: w.dataset.win }).then(() => setTimeout(maxIcon, 120));
});
document.addEventListener('auxclick', e => { const g = e.target.closest('[data-go]'); if (g && e.button === 1) { newTab(g.dataset.go); renderTabs(); } });
$('xhead').addEventListener('click', e => { const b = e.target.closest('[data-sort]'); if (!b) return; const s = T().sort; if (s.k === b.dataset.sort) s.d = -s.d; else { s.k = b.dataset.sort; s.d = b.dataset.sort === 'name' || b.dataset.sort === 'type' ? 1 : -1; } renderHead(); renderBody(); });
$('back').onclick = back; $('fwd').onclick = fwd; $('up').onclick = up; $('reload').onclick = () => load(true);
// the maximise button shows restore while the window is maximized
const MAX_ICON = '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><rect x="2.1" y="2.1" width="7.8" height="7.8" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>', RESTORE_ICON = '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><rect x="2" y="3.8" width="6.2" height="6.2" rx="1.3" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M4 3.8V3a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1h-.8" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>';
async function maxIcon() {
  // maximized, or (Orbis full screen) filling the screen
  let m = false; try { m = await invoke('explorer_maxed'); } catch { return; }
  const b = document.querySelector('[data-win="max"]'); if (!b) return;
  b.innerHTML = m ? RESTORE_ICON : MAX_ICON; b.title = m ? 'Restore' : 'Maximise'; b.setAttribute('aria-label', b.title);
}
addEventListener('resize', maxIcon); maxIcon();
window.__TAURI__.event.listen('explorer-maxed', () => setTimeout(maxIcon, 60));
document.querySelector('.xtop').addEventListener('dblclick', e => { if (!e.target.closest('button')) invoke('explorer_win', { action: 'max' }); });
// the address: crumbs to click, or a path to type
function editAddr() { const i = $('addrin'); $('crumbs').hidden = true; i.hidden = false; i.value = T().path || ''; i.focus(); i.select(); }
$('addr').addEventListener('click', e => { if (!e.target.closest('button')) editAddr(); });
$('addrin').addEventListener('keydown', async e => {
  e.stopPropagation();
  if (e.key === 'Escape') { $('addrin').blur(); return; }
  if (e.key !== 'Enter') return;
  let v = $('addrin').value.trim().replace(/^"|"$/g, '').replace(/\//g, '\\');
  const named = places.folders.find(([n]) => n.toLowerCase() === v.toLowerCase());
  if (named) v = named[1]; else if (/^this pc$/i.test(v)) v = ''; else if (/^%\w+%/.test(v)) { toast('Type the folder itself, like C:\\Users'); return; }
  if (/^[a-z]:$/i.test(v)) v += '\\';
  const l = v ? await invoke('fs_list', { path: v, hidden: false }).catch(() => ({ error: 'no' })) : { error: '' };
  if (l.error) { toast(`Can't open ${v}`); return; }
  $('addrin').blur(); go(v);
});
$('addrin').addEventListener('blur', () => { $('addrin').hidden = true; $('crumbs').hidden = false; });
// find in this folder, as you type
$('find').addEventListener('input', () => { T().find = $('find').value; renderBody(); renderStatus(); });
$('find').addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Escape') { $('find').value = ''; T().find = ''; renderBody(); renderStatus(); $('pane').focus(); } if (e.key === 'Enter' || e.key === 'ArrowDown') { $('pane').focus(); if (items.length) pick(0, 'one'); } });

// ---------------------------------------------------------------- the keyboard
let typed = '', typedT = 0;
addEventListener('keydown', e => {
  if (e.target.tagName === 'INPUT') return;
  const t = T(), c = e.ctrlKey, k = e.key;
  const perRow = view === 'grid' ? cols : 1, page = Math.max(1, Math.floor($('scroll').clientHeight / (view === 'grid' ? TILE : ROW))) * perRow;
  const keys = {
    ArrowDown: () => move(perRow, e.shiftKey), ArrowUp: () => move(-perRow, e.shiftKey),
    ArrowRight: () => e.altKey ? fwd() : view === 'grid' ? move(1, e.shiftKey) : null,
    ArrowLeft: () => e.altKey ? back() : view === 'grid' ? move(-1, e.shiftKey) : null,
    PageDown: () => move(page, e.shiftKey), PageUp: () => move(-page, e.shiftKey),
    Home: () => move(-1e9, e.shiftKey), End: () => move(1e9, e.shiftKey),
    Enter: () => openItems(selected()), Backspace: () => back(), F2: () => act('rename'), F5: () => load(true), Delete: () => act('delete', e),
    F3: () => $('find').focus(), Escape: () => { t.sel = new Set(); refreshMarks(); },
  };
  if (e.altKey && k === 'ArrowUp') { e.preventDefault(); up(); return; }
  if (e.altKey && (k === 'd' || k === 'D')) { e.preventDefault(); editAddr(); return; }
  if (c) {
    const lk = k.toLowerCase();
    const ck = { a: () => { t.sel = new Set(items.map(keyOf)); refreshMarks(); }, c: () => act('copy'), x: () => act('cut'), v: () => act('paste'), l: editAddr, f: () => $('find').focus(), h: () => act('hidden'),
      t: () => { newTab(t.path); switchTab(tabs.length - 1); }, w: () => closeTab(ti), 1: () => setView('list'), 2: () => setView('grid'), tab: () => switchTab((ti + (e.shiftKey ? tabs.length - 1 : 1)) % tabs.length) }[lk];
    if (e.shiftKey && lk === 'n') { e.preventDefault(); act('newfolder'); return; }
    if (ck) { e.preventDefault(); ck(); }
    return;
  }
  if (keys[k]) { e.preventDefault(); keys[k](); return; }
  if (k.length === 1 && !e.altKey && t.path) {   // typing a name jumps to it
    clearTimeout(typedT); typed += k.toLowerCase(); typedT = setTimeout(() => typed = '', 700);
    const i = items.findIndex(x => x.name.toLowerCase().startsWith(typed));
    if (i >= 0) { pick(i, 'one'); scrollToName(keyOf(items[i])); }
  }
});

// ---------------------------------------------------------------- start
(async () => {
  try { places = await invoke('fs_places'); } catch { /* drives later */ }
  newTab(params.get('path') || '', params.get('select') || '');
  await load(false);
  $('pane').focus();
})();
setInterval(() => invoke('fs_places').then(p => { places = p; renderSide(); if (!T().path) renderBody(); renderStatus(); }).catch(() => {}), 15000);

// the side list: a place or a drive gets its own menu (This PC has none)
$('side').addEventListener('contextmenu', e => {
  e.preventDefault();
  const g = e.target.closest('[data-go]'); if (g && g.dataset.go) menu([g.dataset.go], e);
});
