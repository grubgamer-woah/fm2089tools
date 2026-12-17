"""Writes online/public/links.json: the lines the game stores twice (see studio/tools/links.py), as ids only.
The online editor uses it until an online pack (which carries the same links) is uploaded.
Run: python online/dev/make_links.py [path/to/rom.nds]"""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT/'studio'/'tools'), str(ROOT)]
import studio_core as core  # noqa: E402

rom = Path(sys.argv[1]) if len(sys.argv) > 1 else core.find_rom()[0]
if rom is None:
    sys.exit(core.find_rom()[1])
cat = core.Catalog(rom)
out = ROOT/'online'/'public'/'links.json'
out.write_text(json.dumps({'links': cat.twins, 'similar': cat.similar}, indent=0), encoding='utf-8')
print(f'{out}: {len(cat.twins)} linked copies, {len(cat.similar)} similar lines')
