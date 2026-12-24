#!/usr/bin/env python3
"""Crop the Section I + Section II signature area of a signed Plan Signatures PDF.

usage: proof-crop.py SIGNED.pdf OUT.png [DPI]

pdftoppm renders just that part of page one at a high resolution. Pillow adds a
white margin and a hairline frame, then writes the PNG with its DPI recorded.
Use it only on synthetic test pages.
"""
import os
import subprocess
import sys
import tempfile

from PIL import Image, ImageOps

# Points from the top-left of the 595.44 x 770.57 page: from the
# "Legally Responsible Person: Self" row down to the Section II captions.
LEFT, TOP, RIGHT, BOTTOM = 24.0, 140.0, 580.0, 271.4
DEFAULT_DPI = 400


def main(argv):
    if len(argv) < 3:
        sys.exit(__doc__)
    pdf, out = argv[1], argv[2]
    dpi = int(argv[3]) if len(argv) > 3 else DEFAULT_DPI
    scale = dpi / 72.0
    x, y = round(LEFT * scale), round(TOP * scale)
    width, height = round((RIGHT - LEFT) * scale), round((BOTTOM - TOP) * scale)
    with tempfile.TemporaryDirectory() as tmp:
        prefix = os.path.join(tmp, "crop")
        subprocess.run(
            ["pdftoppm", "-png", "-r", str(dpi), "-f", "1", "-l", "1", "-singlefile",
             "-x", str(x), "-y", str(y), "-W", str(width), "-H", str(height), pdf, prefix],
            check=True,
        )
        with Image.open(prefix + ".png") as rendered:
            crop = rendered.convert("RGB")
    framed = ImageOps.expand(crop, border=round(dpi / 12), fill="white")
    framed = ImageOps.expand(framed, border=max(2, dpi // 150), fill=(150, 160, 156))
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    framed.save(out, dpi=(dpi, dpi), optimize=True)
    print("%s: %d x %d px at %d dpi" % (out, framed.width, framed.height, dpi))


if __name__ == "__main__":
    main(sys.argv)
