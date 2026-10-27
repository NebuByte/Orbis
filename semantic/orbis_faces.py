"""Orbis faces: who is in your photos, found and kept on this PC only.

  orbis_faces.py setup          install what it needs (OpenCV, and its two face models: ~40 MB)
  orbis_faces.py scan <list>    find the faces in new or changed photos (lines: mtime TAB size TAB path),
                                forget photos no longer listed, then group the new faces; idle priority
  orbis_faces.py group          group again (after a name was given: groups that are clearly the same
                                person join them)
  orbis_faces.py thumbs         a small copy of every photo with faces that has none yet (the results show
                                these: decoding the originals, often 20+ megapixels, stalled the window)
  orbis_faces.py try <list>     (testing) faces per photo and the time it took; nothing is saved

Faces are found with YuNet and told apart with SFace (OpenCV's models, MIT and Apache-2.0, in faces/ next
to this file). Each face becomes 128 numbers; faces whose numbers are close are the same person. Kept in
%LOCALAPPDATA%\\Orbis\\faces\\faces.db, with a small picture of each face for the People panel.
"""
import ctypes, json, os, sqlite3, sys, time
from pathlib import Path

HERE = Path(__file__).resolve().parent
MODELS = HERE / 'faces'
DET_MODEL = MODELS / 'face_detection_yunet_2023mar.onnx'
REC_MODEL = MODELS / 'face_recognition_sface_2021dec.onnx'
DATA = Path(os.environ['LOCALAPPDATA']) / 'Orbis' / 'faces'
DB = DATA / 'faces.db'
THUMBS = DATA / 'thumbs'
MAX_SIDE = 1280      # a photo is looked at this big at most
MIN_FACE = 40        # pixels across, in that size: smaller faces are too few pixels to tell people apart
SCORE = 0.86         # how sure YuNet must be that it is a face
JOIN = 0.55         # SFace cosine to a group's average face, to join it (OpenCV's same-person line is 0.363;
                     # stricter here: two groups of one person are joined by naming both, two people in one
                     # group are not easily parted)
MERGE = 0.55         # a whole unnamed group this close to someone named is them
TURN = 0.45          # faces turned further than this (nose off the eyes' middle, in eye widths) are skipped:
                     # a profile shows too little to tell people apart
SHARP = 30           # and so are blurred ones (the variance of the face's edges)
PHOTO_THUMB = 384    # the longest side of a photo's small copy (thumbs/p<photo id>.jpg), for the results


# ---------------------------------------------------------------- setup
def setup():
    """OpenCV (headless) into this Python, and the two models from OpenCV's own model zoo."""
    import subprocess
    def step(p, m):
        print(f'STEP {p} {m}', flush=True)
    try:
        import cv2  # noqa: F401
    except ImportError:
        step(10, 'Installing OpenCV')
        uv = HERE / 'bin' / 'uv.exe'
        cmd = [str(uv), 'pip', 'install', '--python', sys.executable, 'opencv-python-headless'] if uv.exists() \
            else [sys.executable, '-m', 'pip', 'install', '--disable-pip-version-check', 'opencv-python-headless']
        if subprocess.run(cmd, capture_output=True, creationflags=0x08000000).returncode:
            print('ERROR could not install OpenCV', flush=True)
            return
    from huggingface_hub import hf_hub_download
    for p, (repo, f) in ((50, ('opencv/face_detection_yunet', DET_MODEL.name)), (60, ('opencv/face_recognition_sface', REC_MODEL.name))):
        if not (MODELS / f).exists():
            step(p, 'Downloading the face models')
            hf_hub_download(repo, f, local_dir=str(MODELS))
    step(100, 'Ready')


def available():
    try:
        import cv2  # noqa: F401
    except ImportError:
        return False
    return DET_MODEL.exists() and REC_MODEL.exists()


# ---------------------------------------------------------------- finding faces
def models():
    import cv2
    cv2.setNumThreads(2)
    det = cv2.FaceDetectorYN.create(str(DET_MODEL), '', (320, 320), SCORE, 0.3, 5000)
    rec = cv2.FaceRecognizerSF.create(str(REC_MODEL), '')
    return det, rec


def read(path):
    """The photo, the right way up (np.fromfile: cv2.imread cannot open names in Arabic)."""
    import cv2, numpy as np
    data = np.fromfile(path, dtype=np.uint8)
    if not data.size:
        return None
    # a big JPEG decodes at half or a quarter of its size almost for free (faces need no more)
    jpg = data[:2].tobytes() == b'\xff\xd8'
    flag = cv2.IMREAD_REDUCED_COLOR_4 if jpg and data.size > 6_000_000 else cv2.IMREAD_REDUCED_COLOR_2 if jpg and data.size > 1_200_000 else cv2.IMREAD_COLOR
    return cv2.imdecode(data, flag)


def faces_in(det, rec, img):
    """[(box in the original photo, score, 128 numbers, the face as a small square picture)]"""
    import cv2, numpy as np
    h, w = img.shape[:2]
    k = min(1.0, MAX_SIDE / max(h, w))
    small = cv2.resize(img, (max(1, int(w * k)), max(1, int(h * k))), interpolation=cv2.INTER_AREA) if k < 1 else img
    det.setInputSize((small.shape[1], small.shape[0]))
    _, found = det.detect(small)
    out = []
    for f in (found if found is not None else []):
        x, y, fw, fh, score = f[0], f[1], f[2], f[3], f[14]
        if min(fw, fh) < MIN_FACE:
            continue
        (rx, ry), (lx, ly), (nx, _) = (f[4], f[5]), (f[6], f[7]), (f[8], f[9])
        eyes = ((lx - rx) ** 2 + (ly - ry) ** 2) ** .5
        if eyes < 0.25 * fw or abs(nx - (rx + lx) / 2) / max(eyes, 1) > TURN:
            continue                                   # turned away
        crop = rec.alignCrop(small, f)                 # 112 x 112, eyes level
        if cv2.Laplacian(cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY), cv2.CV_64F).var() < SHARP:
            continue                                   # blurred
        e = rec.feature(crop).flatten().astype(np.float32)
        e /= (np.linalg.norm(e) + 1e-9)
        out.append(((x / k, y / k, fw / k, fh / k), float(score), e, crop))
    return out


# ---------------------------------------------------------------- the store
def connect():
    DATA.mkdir(parents=True, exist_ok=True)
    THUMBS.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(DB, timeout=30)
    db.execute('pragma journal_mode=wal')
    db.executescript('''
        create table if not exists photos(id integer primary key, path text unique, mtime integer, size integer, w integer, h integer, n integer);
        create table if not exists faces(id integer primary key, photo integer, x real, y real, w real, h real, score real, emb blob, grp integer);
        create index if not exists faces_photo on faces(photo);
        create index if not exists faces_grp on faces(grp);
        create table if not exists people(id integer primary key, name text, me integer default 0, aliases text default '');   -- a name can be two people's; aliases: their other names
        create table if not exists grps(id integer primary key, person integer, hidden integer default 0);
    ''')
    return db


def status(**kw):
    kw['ts'] = int(time.time())
    (DATA / 'status.tmp.json').write_text(json.dumps(kw), 'utf-8')
    os.replace(DATA / 'status.tmp.json', DATA / 'status.json')


def counts(db):
    return dict(photos=db.execute('select count(*) from photos').fetchone()[0],
                faces=db.execute('select count(*) from faces').fetchone()[0],
                people=db.execute('select count(*) from people').fetchone()[0])


# ---------------------------------------------------------------- grouping
def group(db):
    """New faces join the closest group (its average face) when close enough, else start a group of
    their own. Groups are never re-made: a name you gave stays where you put it. Then an unnamed group
    that is plainly someone already named joins them."""
    import numpy as np
    rows = db.execute('select id, emb, grp from faces').fetchall()
    if not rows:
        return
    ids = np.array([r[0] for r in rows])
    emb = np.stack([np.frombuffer(r[1], np.float32) for r in rows])
    grp = np.array([r[2] if r[2] is not None else -1 for r in rows])
    cents, gids = [], []
    for g in sorted(set(grp[grp >= 0].tolist())):
        c = emb[grp == g].mean(0)
        cents.append(c / (np.linalg.norm(c) + 1e-9)); gids.append(g)
    cent = np.stack(cents) if cents else np.zeros((0, emb.shape[1]), np.float32)
    count = {g: int((grp == g).sum()) for g in gids}
    for i in np.where(grp < 0)[0]:
        e = emb[i]
        if len(gids):
            sims = cent @ e
            j = int(sims.argmax())
            if sims[j] >= JOIN:
                g = gids[j]
                n = count[g]
                c = cent[j] * n + e
                cent[j] = c / (np.linalg.norm(c) + 1e-9)
                count[g] = n + 1
                db.execute('update faces set grp=? where id=?', (g, int(ids[i])))
                continue
        g = db.execute('insert into grps(person) values(null)').lastrowid
        gids.append(g); count[g] = 1
        cent = np.vstack([cent, e[None]]) if len(cent) else e[None].copy()
        db.execute('update faces set grp=? where id=?', (g, int(ids[i])))
    db.commit()
    # unnamed groups that are clearly someone already named
    named = db.execute('select g.id, g.person from grps g where g.person is not null').fetchall()
    if named:
        by_person = {}
        for g, p in named:
            m = emb[grp == g] if g in set(grp.tolist()) else None
            if m is not None and len(m):
                by_person.setdefault(p, []).append(m)
        pc = {p: (lambda c: c / (np.linalg.norm(c) + 1e-9))(np.vstack(ms).mean(0)) for p, ms in by_person.items()}
        for g, in db.execute('select id from grps where person is null and hidden = 0').fetchall():
            m = emb[grp == g]
            if not len(m) or not pc:
                continue
            c = m.mean(0); c /= (np.linalg.norm(c) + 1e-9)
            p, s = max(((p, float(v @ c)) for p, v in pc.items()), key=lambda x: x[1])
            if s >= MERGE:
                db.execute('update grps set person=? where id=?', (p, g))
        db.commit()


# ---------------------------------------------------------------- scanning
def scan(listfile):
    import msvcrt, cv2
    ctypes.windll.kernel32.SetPriorityClass(ctypes.windll.kernel32.GetCurrentProcess(), 0x40)   # IDLE
    DATA.mkdir(parents=True, exist_ok=True)
    lock = open(DATA / 'scan.lock', 'a+')
    try:
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
    except OSError:
        print(json.dumps({'busy': 'another scan is running'}), flush=True)
        return
    want = {}
    for line in open(listfile, encoding='utf-8'):
        parts = line.rstrip('\n').split('\t', 2)
        if len(parts) == 3:
            want[parts[2]] = (int(parts[0]), int(parts[1]))
    db = connect()
    have = {p: (i, m, s) for i, p, m, s in db.execute('select id, path, mtime, size from photos')}
    for p, (i, _, _) in have.items():
        if p not in want:
            forget(db, i)
    db.commit()
    # camera and phone photos (JPEG) before PNGs (mostly screens and graphics), the newest first: the ones
    # you are likeliest to look for
    todo = sorted(((p, m, s) for p, (m, s) in want.items() if p not in have or have[p][1:] != (m, s)),
                  key=lambda x: (not x[0].lower().endswith(('.jpg', '.jpeg')), -x[1]))
    print(json.dumps({'kept': len(want) - len(todo), 'todo': len(todo)}), flush=True)
    status(running=True, done=0, of=len(todo), **counts(db))
    det, rec = models()
    t0, done = time.time(), 0
    for path, mtime, size in todo:
        try:
            img = read(path)
        except Exception:
            img = None
        old = have.get(path)
        if old:
            forget(db, old[0])
        if img is None:
            db.execute('insert into photos(path, mtime, size, w, h, n) values(?,?,?,?,?,0)', (path, mtime, size, 0, 0))
        else:
            try:
                found = faces_in(det, rec, img)
            except Exception:
                found = []
            pid = db.execute('insert into photos(path, mtime, size, w, h, n) values(?,?,?,?,?,?)',
                             (path, mtime, size, img.shape[1], img.shape[0], len(found))).lastrowid
            for (x, y, w, h), score, e, crop in found:
                fid = db.execute('insert into faces(photo, x, y, w, h, score, emb) values(?,?,?,?,?,?,?)',
                                 (pid, x, y, w, h, score, e.tobytes())).lastrowid
                cv2.imwrite(str(THUMBS / f'{fid}.jpg'), crop, [cv2.IMWRITE_JPEG_QUALITY, 88])
            if found:
                photo_thumb(img, pid)
        db.commit()                                    # each photo at once: naming someone meanwhile never waits long
        done += 1
        if done % 100 == 0:
            if done % 500 == 0:
                group(db)                              # the People panel fills in as the photos are looked at
            status(running=True, done=done, of=len(todo), **counts(db))
            print(json.dumps({'done': done, 'of': len(todo), 'sec': round(time.time() - t0)}), flush=True)
    db.commit()
    group(db)
    status(running=False, done=done, of=len(todo), built=int(time.time()), **counts(db))
    print(json.dumps({**counts(db), 'sec': round(time.time() - t0)}), flush=True)


def photo_thumb(img, pid):
    """The photo's small copy, for the results."""
    import cv2
    h, w = img.shape[:2]
    k = PHOTO_THUMB / max(h, w)
    small = cv2.resize(img, (max(1, round(w * k)), max(1, round(h * k))), interpolation=cv2.INTER_AREA) if k < 1 else img
    cv2.imwrite(str(THUMBS / f'p{pid}.jpg'), small, [cv2.IMWRITE_JPEG_QUALITY, 82])


def thumbs():
    """A small copy of every photo with faces that has none yet (photos looked at before small copies were kept)."""
    ctypes.windll.kernel32.SetPriorityClass(ctypes.windll.kernel32.GetCurrentProcess(), 0x40)   # IDLE
    db = connect()
    t0, made = time.time(), 0
    for pid, path in db.execute('select id, path from photos where n > 0 order by mtime desc').fetchall():
        if (THUMBS / f'p{pid}.jpg').exists():
            continue
        try:
            img = read(path)
        except Exception:
            img = None
        if img is not None:
            photo_thumb(img, pid)
            made += 1
    print(json.dumps({'made': made, 'sec': round(time.time() - t0)}), flush=True)


def forget(db, photo_id):
    for name in [f'{fid}.jpg' for fid, in db.execute('select id from faces where photo=?', (photo_id,)).fetchall()] + [f'p{photo_id}.jpg']:
        try:
            (THUMBS / name).unlink()
        except OSError:
            pass
    db.execute('delete from faces where photo=?', (photo_id,))
    db.execute('delete from photos where id=?', (photo_id,))


def try_list(listfile):
    det, rec = models()
    tot, nf, n = 0.0, 0, 0
    for line in open(listfile, encoding='utf-8-sig'):
        path = line.strip().replace('\\\\', '\\')
        if not path:
            continue
        t = time.time()
        img = read(path)
        found = faces_in(det, rec, img) if img is not None else []
        dt = (time.time() - t) * 1000
        tot += dt; nf += len(found); n += 1
        print(f'{len(found)} faces  {dt:6.0f} ms  {os.path.basename(path)[:60]}', flush=True)
    print(f'{n} photos, {nf} faces, {tot / max(n, 1):.0f} ms a photo on average', flush=True)


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    cmd = sys.argv[1] if len(sys.argv) > 1 else ''
    if cmd == 'setup':
        setup()
    elif cmd == 'scan' and len(sys.argv) > 2:
        scan(sys.argv[2])
    elif cmd == 'group':
        db = connect(); group(db); print(json.dumps(counts(db)))
    elif cmd == 'thumbs':
        thumbs()
    elif cmd == 'try' and len(sys.argv) > 2:
        try_list(sys.argv[2])
    elif cmd == 'available':
        print(json.dumps({'available': available()}))
    else:
        print(__doc__)
