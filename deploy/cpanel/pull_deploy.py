"""Pull validated Kiyometa GitHub build artifacts; static app ONLY."""
import argparse
import fcntl
import hashlib
import io
import json
import os
import re
import stat
import tempfile
import urllib.request
import urllib.error
import zipfile
from pathlib import Path, PurePosixPath

os.umask(0o077)
ROOT = Path(__file__).resolve().parent
DOCROOT = ROOT.parent / 'public_html' / 'app.kiyometa.co.jp'
REPO = 'Jayszrs/kiyometaapp'
CHANNEL = 'main'  # Switch to production only after a tested merge and release.
STATE = ROOT / 'deploy-state.json'
LOCK = ROOT / 'deploy.lock'
BASE = f'https://api.github.com/repos/{REPO}'
MAX_ZIP = 50 * 1024 * 1024
MAX_MEMBER = 30 * 1024 * 1024
TOP_LEVEL = {'index.html', 'offline-sw.js', 'favicon.png', 'app-logo.png'}
SUFFIXES = {'.js','.css','.png','.webp','.jpg','.jpeg','.svg','.ico','.woff','.woff2','.ttf','.otf','.wasm'}
SHA = re.compile(r'^[a-f0-9]{40}$')
DIGEST = re.compile(r'^[a-f0-9]{64}$')
ASSET = re.compile(r'^assets/[A-Za-z0-9_./-]+$')
URL = 'https://app.kiyometa.co.jp'

def get(url, maxbytes, json_data=False):
    req = urllib.request.Request(url, headers={'User-Agent':'Kiyometa-Hosting-Deploy/1.0','Accept':'application/vnd.github+json' if json_data else '*/*'})
    with urllib.request.urlopen(req,timeout=30) as r:
        # TLS verification is enabled. GitHub follows asset-download redirects to
        # its GitHub-owned signed download endpoints.
        data = r.read(maxbytes+1)
    if len(data)>maxbytes: raise ValueError('Download too large')
    return json.loads(data) if json_data else data

def get_release(commit):
    tag=f'hosting-{CHANNEL}-{commit}'
    try:
        release=get(f'{BASE}/releases/tags/{tag}', 256*1024, True)
    except urllib.error.HTTPError as e:
        if e.code==404:return None
        raise
    if release.get('draft') or release.get('tag_name')!=tag:
        raise ValueError('Unexpected release')
    return release

def asset_url(release,name):
    items=[a for a in release.get('assets',[]) if a.get('name')==name and a.get('state')=='uploaded']
    expected=f'https://github.com/{REPO}/releases/download/{release["tag_name"]}/{name}'
    if len(items)!=1 or items[0].get('browser_download_url')!=expected:raise ValueError('Invalid or incomplete release asset')
    return expected

def validate(blob):
    files={}
    with zipfile.ZipFile(io.BytesIO(blob)) as z:
        info=z.infolist()
        if not 4<=len(info)<=1500 or sum(i.file_size for i in info)>100*1024*1024:raise ValueError('Invalid archive size')
        for i in info:
            p=PurePosixPath(i.filename)
            if i.is_dir() or i.filename in files or p.is_absolute() or '..' in p.parts or any(part.startswith('.') for part in p.parts) or '\\' in i.filename:
                raise ValueError('Invalid archive path')
            if stat.S_ISLNK(i.external_attr>>16) or i.file_size>MAX_MEMBER:raise ValueError('Invalid member')
            if i.filename not in TOP_LEVEL and (not ASSET.fullmatch(i.filename) or p.suffix not in SUFFIXES):
                raise ValueError('Unexpected build member')
            files[i.filename]=z.read(i)
    if not TOP_LEVEL<=files.keys():raise ValueError('Incomplete app build')
    html=files['index.html'].decode('utf-8')
    if not all(x in html for x in ['Kiyometa Order Management','kiyometa-low-latency','noindex','</head>']):raise ValueError('Missing production shell protections')
    js=[v for k,v in files.items() if k.startswith('assets/') and k.endswith('.js')]
    if not any(b'qdwhfmkeomltmfovgwed.supabase.co' in v for v in js) or not any(b'/ocr/jobs' in v for v in js):raise ValueError('Incorrect Tokyo or OCR configuration')
    required=set(re.findall(r'(?:src|href)="(/assets/[^"]+)"',html))
    if not required or any(x[1:] not in files for x in required):raise ValueError('Missing app asset')
    return files

def atomic(path,data):
    path.parent.mkdir(parents=True,exist_ok=True,mode=0o755)
    fd,name=tempfile.mkstemp(prefix='._deploy-',dir=path.parent)
    try:
        with os.fdopen(fd,'wb') as f:f.write(data);f.flush();os.fsync(f.fileno())
        os.chmod(name,0o644)
        os.replace(name,path)
    finally:
        if os.path.exists(name):os.unlink(name)

def current_commit():
    try:return json.loads(STATE.read_text()).get('commit')
    except (OSError,ValueError):return None

def deploy(files,commit):
    if not (DOCROOT/'index.html').is_file() or not (DOCROOT/'.htaccess').is_file():raise ValueError('Missing established docroot')
    if DOCROOT.is_symlink():raise ValueError('Unexpected document root')
    # Check all immutable assets before changing anything. Never overwrite a
    # different asset at an existing content-hashed name, or touch OCR/data.
    for name,data in files.items():
        if not name.startswith('assets/'):continue
        path=DOCROOT/name
        if any(p.is_symlink() for p in [path,*path.parents] if p!=DOCROOT.parent.parent):raise ValueError('Unsafe asset symlink')
        if path.exists() and path.read_bytes()!=data:raise ValueError('Existing immutable asset differs')
    backups={name:(DOCROOT/name).read_bytes() for name in TOP_LEVEL if (DOCROOT/name).is_file()}
    for name,data in files.items():
        path=DOCROOT/name
        if name.startswith('assets/') and not path.exists():atomic(path,data)
    files['index.html']=files['index.html'].replace(b'</head>',f'<meta name="kiyometa-build" content="{commit}" />\n</head>'.encode(),1)
    try:
        for name in ('favicon.png','app-logo.png','offline-sw.js','index.html'):atomic(DOCROOT/name,files[name])
        live=get(f'{URL}/?deploy_check={commit}',2*1024*1024)
        health=get(f'{URL}/ocr/health',4096,True)
        if commit.encode() not in live or health.get('status')!='ready':raise ValueError('Live check failed')
    except Exception:
        for name,data in backups.items():atomic(DOCROOT/name,data)
        raise
    # Keep a private one-release rollback copy of the prior HTML and SW.
    rollback=ROOT/'deploy-rollback'
    rollback.mkdir(mode=0o700,exist_ok=True)
    for name,data in backups.items():
        (rollback/name).write_bytes(data);os.chmod(rollback/name,0o600)
    temp=STATE.with_suffix('.tmp')
    temp.write_text(json.dumps({'branch':CHANNEL,'commit':commit}))
    os.replace(temp,STATE)

def main(apply=False):
    if CHANNEL not in ('main','production'):raise ValueError('Unexpected channel')
    with open(LOCK,'a+b') as f:
        try:fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:print('Another deploy is running');return
        head=get(f'{BASE}/git/ref/heads/{CHANNEL}',32*1024,True).get('object',{}).get('sha','')
        if not SHA.fullmatch(head):raise ValueError('Invalid branch head')
        if current_commit()==head:print('Already current:',head[:12]);return
        rel=get_release(head)
        if rel is None:print('No validated build for current',CHANNEL,head[:12],'- existing live app untouched');return
        expected=get(asset_url(rel,'kiyometa-web.sha256'),128).decode('ascii').strip()
        if not DIGEST.fullmatch(expected):raise ValueError('Invalid checksum')
        blob=get(asset_url(rel,'kiyometa-web.zip'),MAX_ZIP)
        if hashlib.sha256(blob).hexdigest()!=expected:raise ValueError('Archive checksum mismatch')
        files=validate(blob)
        if not apply:print('DRY RUN PASSED:',CHANNEL,head[:12],len(files),'files; live app unchanged');return
        # Recheck branch head after downloading; do not deploy an obsolete build.
        now=get(f'{BASE}/git/ref/heads/{CHANNEL}',32*1024,True).get('object',{}).get('sha','')
        if now!=head:print('New commit arrived; defer to next deployment');return
        deploy(files,head);print('DEPLOYED:',CHANNEL,head[:12],len(files),'files; app and OCR health verified')

if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--apply',action='store_true')
    main(parser.parse_args().apply)
