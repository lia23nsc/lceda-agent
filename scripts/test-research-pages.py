import subprocess, sys, tempfile, json
from pathlib import Path
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

with tempfile.TemporaryDirectory() as root:
    path = Path(root) / 'sample.pdf'
    writer = PdfWriter()
    page = writer.add_blank_page(200, 200)
    font = DictionaryObject({NameObject('/Type'):NameObject('/Font'),NameObject('/Subtype'):NameObject('/Type1'),NameObject('/BaseFont'):NameObject('/Helvetica')})
    page[NameObject('/Resources')] = DictionaryObject({NameObject('/Font'):DictionaryObject({NameObject('/F'): font})})
    data = DecodedStreamObject()
    data.set_data(b'BT /F 12 Tf 10 100 Td (sample) Tj ET')
    page[NameObject('/Contents')] = data
    writer.add_blank_page(200, 200)
    writer.write(path)
    pages = json.loads(subprocess.check_output([sys.executable, Path(__file__).with_name('research-pages.py'),path]))
    assert pages[0]['text'].strip() == 'sample'
    assert pages[1] == {'page':2,'text':''}
