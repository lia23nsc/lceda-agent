"""Read the reviewed ST revision only. Keep the original PDF outside Git."""
import hashlib
import json
import logging
import pathlib
import re
import subprocess
import sys

from pypdf import PdfReader

URL = "https://www.st.com/resource/en/datasheet/stm32f103c8.pdf"
DIGEST = "1e54ce18e6c34c5b4a78986f26e245e143748c721009fc9af5953795c30686bc"


def extract(path):
    if not path.exists():
        pdf = subprocess.check_output(["curl", "-fsS", "--max-time", "60",
                                       "-A", "LCEDA-Agent/1.0", URL])
        if hashlib.sha256(pdf).hexdigest() != DIGEST:
            raise ValueError("Unknown ST revision. Review before updating.")
        with path.open("xb") as target:
            target.write(pdf)
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    if digest != DIGEST:
        raise ValueError("Unexpected datasheet digest")
    logging.getLogger("pypdf").setLevel(logging.ERROR)
    doc = PdfReader(path)
    labels, pages = {}, {}
    for page in range(28, 34):
        text = doc.pages[page-1].extract_text(extraction_mode="layout")
        if "DS5319 Rev 20" not in text:
            raise ValueError("Revision mismatch")
        for line in text.splitlines():
            row = line.split()
            if len(row) < 8 or not row[2].isdigit():
                continue
            if not re.fullmatch(r"V(?:BAT|SSA|DDA|SS_[123]|DD_[123])|NRST|BOOT0|PA1[34]", row[7]):
                continue
            pin = int(row[2])
            if pin in labels or not 1 <= pin <= 48:
                raise ValueError("Ambiguous LQFP48 column")
            labels[pin], pages[pin] = row[7], page
    figure = doc.pages[35].extract_text(extraction_mode="layout").replace("μ", "µ")
    bulk = re.search(r"(\d+\.\d+) µF capacitor must be connected to (VDD\d)", figure)
    caps = sorted(set(re.findall(r"\b(\d+(?:\.\d+)?)\s*([nµ]F)",figure)))
    if len(labels) != 13 or not bulk or not caps:
        raise ValueError("Incomplete pin or power evidence")
    return dict(source=URL, sha256=digest, revision="DS5319 Rev 20", labels=labels,
                pages=pages, figurePage=36, bulkPin=bulk[2], bulk=bulk[1]+"uF",
                values=[n+unit.replace("µ","u") for n,unit in caps])


if __name__ == "__main__":
    print(json.dumps(extract(pathlib.Path(sys.argv[1])), indent=2))
