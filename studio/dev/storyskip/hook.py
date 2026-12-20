"""Story-skip hooks (test build only).
- L+R on the map or command menu: every hostile unit's body HP drops to 1, so any hit destroys it
  (real kills, every mission event and line of dialogue still plays).
- L+R while the End Phase Yes/No box is up, then Yes: every hostile unit is destroyed and the
  mission's own victory check runs (its normal victory scene, route flags kept).
"""
import struct
from keystone import *
HOOK=0x2122270
TABLE=0x2122480   # 62 u32 per mission index: 0=kill+T4 case1, 1=kill+T1, 0xff=skip off, >=0x2000000 script address
FLAG=0x2122578    # 1 = skip armed
SITES=(0x207e8a4,0x207e8b8)   # ov3 task dispatcher: ldr r1,[r0,#4] -> bl hook
SITE2=0x207ff24               # ov3 event post 0x207fecc: ldr r6,[r1,r6,lsl#2] -> bl hook2
SRC='''
hook:
    push {r2, r3}
    ldr r1, [r0, #4]
    ldr r2, =0x4000130
    ldrh r2, [r2]
    tst r2, #0x300
    bne done
    ldr r2, =0x21d9bd8
    cmp r1, r2
    bne weak
    ldr r2, =FLAG
    mov r3, #1
    str r3, [r2]
    b done
weak:
    ldr r2, =0x21d295c
    cmp r1, r2
    ldrne r2, =0x21d0804
    cmpne r1, r2
    bne done
    push {r0, r1}
    ldr r0, =0x2127834
    ldr r0, [r0, #0x730]
    ldr r1, [r0, #4]
    ldr r0, [r0]
wl:
    subs r1, r1, #1
    blt wdone
    ldrb r2, [r0, #0x68]
    tst r2, #0x80
    beq wn
    ldrsh r2, [r0, #0x80]
    cmp r2, #1
    movgt r2, #1
    strhgt r2, [r0, #0x80]
    ldrsh r2, [r0, #0x86]
    cmp r2, #0
    movgt r2, #0
    strhgt r2, [r0, #0x86]
    ldrsh r2, [r0, #0x8c]
    cmp r2, #0
    movgt r2, #0
    strhgt r2, [r0, #0x8c]
    ldrsh r2, [r0, #0x92]
    cmp r2, #0
    movgt r2, #0
    strhgt r2, [r0, #0x92]
wn:
    add r0, r0, #0xfc
    b wl
wdone:
    pop {r0, r1}
done:
    pop {r2, r3}
    bx lr
hook2:
    ldr r6, [r1, r6, lsl #2]
    push {r0-r5, lr}
    ldr r2, =FLAG
    ldr r3, [r2]
    cmp r8, #0
    moveq r3, #0
    streq r3, [r2]
    cmp r3, #0
    beq out
    cmp r8, #8
    beq go
    cmp r8, #4
    bne out
    cmp r7, #1
    bne out
go:
    mov r0, #0
    str r0, [r2]
    bl 0x2094940
    ldrh r4, [r0]
    cmp r4, #62
    bhs out
    ldr r1, =TABLE
    ldr r5, [r1, r4, lsl #2]
    cmp r5, #0xff
    beq out
    ldr r0, =0x2127834
    ldr r0, [r0, #0x730]
    ldr r1, [r0, #4]
    ldr r0, [r0]
kill:
    subs r1, r1, #1
    blt killed
    ldrb r2, [r0, #0x68]
    tst r2, #0x80
    beq next
    ldrh r2, [r0, #0x62]
    orr r2, r2, #2
    strh r2, [r0, #0x62]
    mov r2, #0
    strh r2, [r0, #0x80]
next:
    add r0, r0, #0xfc
    b kill
killed:
    cmp r5, #0x100
    movhs r6, r5
    bhs out
    ldr r1, =0x2100304
    cmp r5, #1
    ldreq r1, [r1, #4]
    ldrne r1, [r1, #8]
    ldr r6, [r1, r4, lsl #2]
    bl 0x2093fa0
    add r1, r0, #0xa5
    add r1, r1, #0xe800
    cmp r5, #1
    moveq r0, #0
    movne r0, #1
    bl 0x2092c6c
out:
    pop {r0-r5, lr}
    bx lr
'''
def asm():
    src=SRC.replace('=FLAG','=%#x'%FLAG).replace('=TABLE','=%#x'%TABLE)
    ks=Ks(KS_ARCH_ARM,KS_MODE_ARM)
    enc,_=ks.asm(src,HOOK)
    return bytes(enc)
def labels():
    c=asm()
    h2=c.find(struct.pack('<I',0xE7916106))
    assert h2>0 and h2%4==0
    return {'hook2':HOOK+h2}
def bl(src,dst):
    off=(dst-src-8)>>2
    return struct.pack('<I',0xEB000000|(off&0xFFFFFF))
def writes(tab):
    c=asm(); assert HOOK+len(c)<=TABLE, hex(HOOK+len(c))
    L=labels()
    w=[(HOOK,c),(TABLE,struct.pack('<62I',*tab)),(FLAG,b'\0'*4)]
    w+=[(s,bl(s,HOOK)) for s in SITES]+[(SITE2,bl(SITE2,L['hook2']))]
    return w
if __name__=='__main__':
    c=asm(); L=labels(); print(len(c), hex(HOOK+len(c)), {k:hex(v) for k,v in L.items()})
    
