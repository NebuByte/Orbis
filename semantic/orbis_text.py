"""Orbis exact text: the words and numbers inside your documents, for finding a serial number, an
invoice number or a part code exactly (search by meaning can't: a number has no meaning to match).

  orbis_text.py index <list>   read the documents in <list> (lines: mtime TAB size TAB path) that are
                               new or changed, forget the ones no longer listed; idle priority
                               (a path <archive>|<path inside> is a document inside an archive)
The text goes into an SQLite full-text index (FTS5) at %LOCALAPPDATA%\\Orbis\\semantic\\text.db, which
Orbis searches directly. Everything stays on this PC.
"""
import ctypes, html, json, os, re, sqlite3, sys, time, zipfile
from concurrent.futures import ProcessPoolExecutor, as_completed
from pathlib import Path

DATA = Path(os.environ['LOCALAPPDATA']) / 'Orbis' / 'semantic'
DB = DATA / 'text.db'
LIMIT = 300_000            # characters kept per document (a few hundred pages of text)
MAX_BYTES = 60 * 1024 * 1024
TAG = re.compile(r'<[^>]+>')
PRINTABLE = re.compile(r'[\x20-\x7e -ɏ؀-ۿ]{4,}')


def _decode(b: bytes) -> str:
    for bom, enc in ((b'\xef\xbb\xbf', 'utf-8'), (b'\xff\xfe', 'utf-16-le'), (b'\xfe\xff', 'utf-16-be')):
        if b.startswith(bom):
            return b[len(bom):].decode(enc, 'ignore')
    try:
        return b.decode('utf-8')
    except UnicodeDecodeError:
        return b.decode('cp1256', 'ignore')


def _xml(z, names):
    out = []
    for n in names:
        try:
            x = z.read(n).decode('utf-8', 'ignore')
        except KeyError:
            continue
        out.append(html.unescape(TAG.sub(' ', re.sub(r'</(w:p|a:p|si|row)>', '\n', x))))
    return '\n'.join(out)


def member_bytes(path: str) -> bytes:
    """A file inside an archive (<archive>|<path inside>, as Orbis lists them): its bytes, taken out
    with 7-Zip (ORBIS_7Z, set by Orbis when it is installed) or else Windows' own tar.exe."""
    import subprocess
    arc, inner = path.split('|', 1)
    z = os.environ.get('ORBIS_7Z') or ''
    cmd = [z, 'e', '-so', '-spd', '-p-', arc, inner.replace('/', '\\')] if z else ['tar.exe', '-xOf', arc, inner]
    try:
        return subprocess.run(cmd, capture_output=True, timeout=180, creationflags=0x08000000).stdout
    except Exception:
        return b''


def via_temp(path: str, read):
    """read(file) on a file inside an archive: taken out into a temporary file, read, deleted."""
    import tempfile
    data = member_bytes(path)
    if not data or len(data) > MAX_BYTES:
        return ''
    fd, tmp = tempfile.mkstemp(suffix=os.path.splitext(path)[1])
    try:
        os.write(fd, data)
        os.close(fd)
        return read(tmp)
    finally:
        try:
            os.remove(tmp)
        except OSError:
            pass


def unpack(arc: str, inners: list, dest: str):
    """Take several files out of one archive at once, into dest: a solid 7z or rar is unpacked once
    for all of them, not once per file. 7-Zip and tar.exe both keep names from climbing out of dest."""
    import subprocess
    z = os.environ.get('ORBIS_7Z') or ''
    try:
        if z:
            lst = os.path.join(dest, '.orbis-list')
            with open(lst, 'w', encoding='utf-8') as f:
                f.write('\n'.join(i.replace('/', '\\') for i in inners))
            subprocess.run([z, 'x', '-y', '-spd', '-p-', '-scsUTF-8', '-o' + dest, arc, '@' + lst],
                           capture_output=True, timeout=1800, creationflags=0x08000000)
            os.remove(lst)
        else:
            for k in range(0, len(inners), 40):            # tar.exe takes the names on its command line
                subprocess.run(['tar.exe', '-xf', arc, '-C', dest] + inners[k:k + 40],
                               capture_output=True, timeout=1800, creationflags=0x08000000)
    except Exception:
        pass


def by_archive(items):
    """items are (path, ...): ordinary paths first, then the files inside each archive, grouped, each
    group as (archive, [(item, path inside)]) - so an archive is opened once for all its documents."""
    plain, groups = [], {}
    for it in items:
        if '|' in it[0]:
            arc, inner = it[0].split('|', 1)
            groups.setdefault(arc, []).append((it, inner))
        else:
            plain.append(it)
    return plain, [(arc, m[k:k + 200]) for arc, m in groups.items() for k in range(0, len(m), 200)]


def text_of(path: str) -> str:
    """All the text of a document: every PDF page, every Excel cell (numbers too), Word and
    PowerPoint text; for old binary formats, the readable runs of text in the file."""
    if '|' in path:
        return via_temp(path, text_of)
    p, ext = Path(path), os.path.splitext(path)[1].lower()
    try:
        if p.stat().st_size > MAX_BYTES:
            return ''
        if ext == '.pdf':
            from pypdf import PdfReader
            out, n = [], 0
            for pg in PdfReader(path).pages[:200]:
                t = pg.extract_text() or ''
                out.append(t); n += len(t)
                if n > LIMIT:
                    break
            return '\n'.join(out)
        if ext in ('.docx', '.pptx', '.xlsx', '.xlsm'):
            with zipfile.ZipFile(path) as z:
                names = z.namelist()
                if ext == '.docx':
                    parts = [n for n in names if re.match(r'word/(document|header\d*|footer\d*|footnotes)\.xml$', n)]
                elif ext == '.pptx':
                    parts = [n for n in names if re.match(r'ppt/(slides|notesSlides)/\w+\d+\.xml$', n)]
                else:   # the text cells, and every sheet (numbers are in the sheets)
                    parts = ['xl/sharedStrings.xml'] + [n for n in names if re.match(r'xl/worksheets/sheet\d+\.xml$', n)]
                return _xml(z, parts)
        if ext == '.xls':
            import xlrd
            out = []
            wb = xlrd.open_workbook(path, on_demand=True)
            for sh in wb.sheets():
                for r in range(min(sh.nrows, 50000)):
                    out.append(' '.join(str(int(v)) if isinstance(v, float) and v.is_integer() else str(v) for v in sh.row_values(r) if v != ''))
            return '\n'.join(out)
        raw = open(path, 'rb').read(LIMIT * 2)
        if ext in ('.doc', '.ppt', '.msg'):          # old binary formats: the readable runs of text
            return '\n'.join(PRINTABLE.findall(raw.decode('latin-1')) + PRINTABLE.findall(raw.decode('utf-16-le', 'ignore')))
        t = _decode(raw)
        return TAG.sub(' ', t) if ext in ('.htm', '.html', '.xml') else t
    except Exception:
        return ''


def _read(job):
    import logging, warnings
    logging.getLogger('pypdf').setLevel(logging.ERROR)     # damaged PDFs are read as far as they go, quietly
    warnings.filterwarnings('ignore')
    path, mtime, size, real = job if len(job) == 4 else (*job, job[0])     # real: an unpacked copy, for a file inside an archive
    # no lone surrogates (broken characters some files carry): SQLite stores UTF-8 only
    return path, mtime, size, text_of(real)[:LIMIT].encode('utf-8', 'ignore').decode('utf-8')


def connect():
    DATA.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(DB)
    db.execute('pragma journal_mode=wal')
    db.execute('create table if not exists files(id integer primary key, path text unique, mtime integer, size integer)')
    db.execute("create virtual table if not exists docs using fts5(body, tokenize='unicode61 remove_diacritics 2')")
    return db


def status(**kw):
    kw['ts'] = int(time.time())
    (DATA / 'text.status.tmp.json').write_text(json.dumps(kw), 'utf-8')
    os.replace(DATA / 'text.status.tmp.json', DATA / 'text.status.json')


def ensure_xlrd():
    """Engines installed by Orbis 1.0 lack xlrd (old .xls files): it is added once, with the engine's own uv.
    Returns (usable, just_added)."""
    try:
        import xlrd  # noqa: F401
        return True, False
    except ImportError:
        pass
    import subprocess
    eng = Path(sys.executable).resolve().parents[2]
    uv = eng / 'bin' / 'uv.exe'
    if not uv.exists():
        return False, False
    env = dict(os.environ, UV_CACHE_DIR=str(eng / 'uv-cache'), UV_PYTHON_INSTALL_DIR=str(eng / 'python'), UV_NO_PROGRESS='1')
    try:
        subprocess.run([str(uv), 'pip', 'install', '--python', sys.executable, 'xlrd'], env=env, timeout=600,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=0x08000000)
        import importlib
        importlib.invalidate_caches()
        import xlrd  # noqa: F401,F811
        return True, True
    except Exception:
        return False, False


def index(listfile):
    import msvcrt
    ctypes.windll.kernel32.SetPriorityClass(ctypes.windll.kernel32.GetCurrentProcess(), 0x40)   # IDLE: workers inherit it
    DATA.mkdir(parents=True, exist_ok=True)
    lock = open(DATA / 'text.lock', 'a+')
    try:
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
    except OSError:
        print(json.dumps({'busy': 'another text run is active'}), flush=True)
        return
    want = {}
    for line in open(listfile, encoding='utf-8'):
        parts = line.rstrip('\n').split('\t', 2)
        if len(parts) == 3:
            want[parts[2]] = (int(parts[0]), int(parts[1]))
    db = connect()
    have = {p: (i, m, s) for i, p, m, s in db.execute('select id, path, mtime, size from files')}
    gone = [have[p][0] for p in have if p not in want]
    for i in gone:
        db.execute('delete from docs where rowid=?', (i,))
        db.execute('delete from files where id=?', (i,))
    db.commit()
    todo = [(p, m, s) for p, (m, s) in want.items() if p not in have or have[p][1:] != (m, s)]
    xls_ok, xls_new = ensure_xlrd()
    if xls_new:     # read as empty before xlrd was there: read them again
        todo += [(p, m, s) for p, (m, s) in want.items() if p.lower().endswith('.xls') and p in have and have[p][1:] == (m, s)]
    elif not xls_ok:  # can't read them yet: not recorded, so they are tried again next time
        todo = [t for t in todo if not t[0].lower().endswith('.xls')]
    total = db.execute('select count(*) from files').fetchone()[0]
    built = json.loads((DATA / 'text.status.json').read_text('utf-8')).get('built', 0) if (DATA / 'text.status.json').exists() else 0
    print(json.dumps({'kept': len(want) - len(todo), 'todo': len(todo), 'gone': len(gone)}), flush=True)
    status(running=True, done=0, of=len(todo), files=total, built=built)
    t0, done = time.time(), 0
    workers = max(1, min(6, (os.cpu_count() or 4) // 4))
    import shutil, tempfile
    plain, groups = by_archive(todo)
    # ordinary documents in slices of 400; then each archive's documents, unpacked together
    batches = [(None, plain[k:k + 400]) for k in range(0, len(plain), 400)] + [(arc, part) for arc, part in groups]
    with ProcessPoolExecutor(max_workers=workers) as ex:
        for arc, batch in batches:
            dest = None
            if arc:
                dest = tempfile.mkdtemp(prefix='orbis-text-')
                unpack(arc, [inner for _, inner in batch], dest)
                jobs = [(*it, os.path.join(dest, inner.replace('/', os.sep))) for it, inner in batch]
            else:
                jobs = batch
            for fut in as_completed([ex.submit(_read, j) for j in jobs]):
                try:
                    path, mtime, size, text = fut.result()
                except Exception:
                    continue
                try:            # one odd document never stops the rest
                    old = have.get(path)
                    if old:
                        db.execute('delete from docs where rowid=?', (old[0],))
                        db.execute('update files set mtime=?, size=? where id=?', (mtime, size, old[0]))
                        rid = old[0]
                    else:
                        rid = db.execute('insert into files(path, mtime, size) values(?,?,?)', (path, mtime, size)).lastrowid
                    if text.strip():
                        db.execute('insert into docs(rowid, body) values(?, ?)', (rid, text))
                except (sqlite3.Error, ValueError, UnicodeError):
                    pass
                done += 1
            if dest:
                shutil.rmtree(dest, ignore_errors=True)
            db.commit()
            total = db.execute('select count(*) from files').fetchone()[0]
            status(running=True, done=done, of=len(todo), files=total, built=built)
            print(json.dumps({'done': done, 'of': len(todo), 'sec': round(time.time() - t0)}), flush=True)
    db.execute("insert into docs(docs) values('optimize')")
    db.commit()
    total = db.execute('select count(*) from files').fetchone()[0]
    status(running=False, done=done, of=len(todo), files=total, built=int(time.time()))
    print(json.dumps({'files': total, 'sec': round(time.time() - t0)}), flush=True)


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    if len(sys.argv) >= 3 and sys.argv[1] == 'index':
        index(sys.argv[2])
    else:
        print(__doc__)
