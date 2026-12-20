import json
import sys
import threading
import os
from pathlib import Path
from pypdf import PdfReader

timer = threading.Timer(30, os._exit, args=(124,))
timer.daemon = True
timer.start()
path = Path(sys.argv[1])
if path.stat().st_size > 25 * 1024 * 1024:
    sys.exit('document too large')
reader = PdfReader(path, strict=True)
if reader.is_encrypted or not 0 < len(reader.pages) <= 400:
    sys.exit('encrypted or unsupported page count')
pages = []
size = 0
for number, page in enumerate(reader.pages, 1):
    text = page.extract_text(extraction_mode='layout' if sys.argv[2:] == ['--layout'] else 'plain')
    size += len(text)
    if size > 2_000_000:
        sys.exit('output too large')
    pages.append(dict(page=number, text=text))
sys.stdout.buffer.write(json.dumps(pages, ensure_ascii=False).encode())
