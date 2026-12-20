"""Patch a built FM2089 ROM in place (same size) with the story-skip hooks."""
import sys,struct; sys.path.insert(0,__import__('os').path.dirname(__file__))
import ndspy.rom, hook
from table import TAB
ORIG={0x207e8a4:0xE5901004,0x207e8b8:0xE5901004,0x207ff24:0xE7916106}
src,dst=sys.argv[1],sys.argv[2]
rom=bytearray(open(src,'rb').read())
r=ndspy.rom.NintendoDSRom(bytes(rom))
ovs=r.loadArm9Overlays()
fat_off,=struct.unpack_from('<I',rom,0x48)
def fstart(fid): return struct.unpack_from('<I',rom,fat_off+8*fid)[0]
for i in (3,5): assert not ovs[i].compressed
def put(a,b):
    for i in (3,5):
        o=ovs[i]
        if o.ramAddress<=a<o.ramAddress+len(o.data):
            off=fstart(o.fileID)+a-o.ramAddress
            if a in ORIG: assert struct.unpack_from('<I',rom,off)[0]==ORIG[a],hex(a)
            rom[off:off+len(b)]=b; return
    raise ValueError(hex(a))
base=ovs[3].ramAddress
o3=fstart(ovs[3].fileID)
assert rom[o3+hook.HOOK-base:o3+hook.FLAG+4-base]==bytes(hook.FLAG+4-hook.HOOK)
for a,b in hook.writes(TAB): put(a,b)
# header CRC unaffected (overlays are outside the secure area/header)
open(dst,'wb').write(rom)
print('ok')
