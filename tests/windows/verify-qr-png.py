"""Decode the saved desktop PNG rather than separately rereading Windows GDI RGBA."""
import subprocess
import sys
from pathlib import Path

from PIL import Image

png, expected = sys.argv[1:]
with Image.open(Path(png)) as input_image:
    image = input_image.convert("RGBA")
assert 140 <= image.width <= 450 and 140 <= image.height <= 450
decode = """
const [width,height,expected]=process.argv.slice(1);
const pixels=Uint8ClampedArray.from(require('node:fs').readFileSync(0));
const result=require('jsqr')(pixels,Number(width),Number(height));
if (result?.data!==expected) process.exit(2);
"""
subprocess.run(["node","-e",decode,str(image.width),str(image.height),expected],
               input=image.tobytes(),check=True)
print("PASS captured QR pixels decode the exact public APK URL.")
