# Builds the offline demo page from the web app and a recording made with packages/orchestrator/scripts/record-demo.js.
# Usage: python docs/demo/build.py <recording.json> <out-dir>
import json, os, re, shutil, sys

HERE = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.join(HERE, '..', '..', 'apps', 'web')
src, out = sys.argv[1], sys.argv[2]
os.makedirs(out, exist_ok=True)

text = open(src, encoding='utf-8').read()
# Local folder names say nothing about the demo and name this computer's user: show a neutral folder instead.
text = re.sub(r'[A-Z]:(\\\\)+Users(\\\\)+(?:[^"\\]+(\\\\)+)*?[0-9a-f]{8}-[0-9a-f-]{27}', lambda m: 'D:' + '\\' * 4 + 'DataWiz' + '\\' * 4 + 'brightline', text)
data = json.loads(text)
for e in data['log']:
    if e['body'][:1] in '[{': json.loads(e['body'])  # every recorded body must still be JSON
leftover = [w for w in ('Users\\', 'datawiz-data', 'scratchpad') if w in text]
if leftover: sys.exit(f'local paths left in the recording: {leftover}')
json.dump({'log': data['log']}, open(os.path.join(out, 'recording.json'), 'w', encoding='utf-8'), separators=(',', ':'))

for f in ('app.js', 'app.css'): shutil.copy(os.path.join(WEB, f), os.path.join(out, f))
shutil.copy(os.path.join(HERE, 'replay.js'), os.path.join(out, 'replay.js'))

index = open(os.path.join(WEB, 'index.html'), encoding='utf-8').read()
index = index.replace('<title>DataWiz</title>', '<title>DataWiz demo</title>\n<meta name="claude:search" content="A clickable demo of DataWiz, an assistant that moves legacy HR files into Oracle HCM through HDL. You start a migration, review the findings, apply fixes, approve the field mapping and watch the load, all on fictional data with a stand-in for Oracle. It looks like a chat-style workspace with stage cards and approval buttons.">')
index = index.replace('href="/app.css"', 'href="app.css"').replace('<script src="/app.js" defer></script>', '<script src="replay.js"></script>\n<script src="app.js" defer></script>\n<link rel="stylesheet" href="demo.css">')
index = index.replace('<body>', '<body>\n<div class="demo-pill" role="note"><span>Demo<span class="long"> on fictional data; Oracle is simulated</span></span> <button id="demo-restart" type="button">Restart demo</button></div>')
open(os.path.join(out, 'index.html'), 'w', encoding='utf-8').write(index)
open(os.path.join(out, 'demo.css'), 'w', encoding='utf-8').write(
  '.demo-pill{position:fixed;bottom:12px;left:12px;z-index:40;display:flex;flex-wrap:wrap;gap:6px 8px;align-items:center;max-width:220px;'
  'background:#fff7e0;color:#4a3500;border:1px solid #e8c766;border-radius:10px;padding:8px 10px;font:12.5px/1.35 system-ui,sans-serif;'
  'box-shadow:0 2px 8px rgba(0,0,0,.18)}'
  '.demo-pill button{font:inherit;font-weight:600;border:1px solid #c9a43c;background:#fff;color:#4a3500;border-radius:999px;padding:4px 12px;cursor:pointer;min-height:30px}'
  '.demo-pill button:focus-visible{outline:2px solid #4a3500;outline-offset:2px}'
  '@media(max-width:900px){.demo-pill{bottom:auto;top:10px;left:50%;transform:translateX(-50%);max-width:none;flex-wrap:nowrap;padding:4px 4px 4px 10px;border-radius:999px}.demo-pill .long{display:none}}'
  '@media(max-width:600px){.demo-pill{top:auto;bottom:150px;left:8px;transform:none}}')
print('built', sorted(os.listdir(out)))
