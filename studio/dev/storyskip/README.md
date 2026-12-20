# Story skip test build

Test-only patch so the team can play through the story quickly to review cutscenes.
Not part of the release patch.

Controls (player turn in battle):
- L+R on the map or command menu: every hostile unit drops to 1 body HP with broken arms/legs,
  so one hit destroys it. Real kills, so every mission event and line of dialogue still plays.
- L+R while the End Phase Yes/No box is up, then Yes: every hostile unit is destroyed and the
  mission's own after-attack (or after-move) victory check runs, so its normal victory scene,
  results and route flags follow. Only on for missions whose victory is "destroy all" (`table.py`).

Make a test ROM from a Studio build (needs `pip install keystone-engine ndspy`):

    python inplace.py "builds/<build>/FM2089 English.nds" "FM2089 English (story skip test).nds"

Code facts:
- Hooks live in the ov3 config-options cave (0x2122270-0x21225c8), after options.py's code.
- ov3 task dispatcher 0x207e8a4/0x207e8b8 (`ldr r1,[r0,#4]`) -> L+R check by current state
  (0x21d295c move, 0x21d0804 command menu, 0x21d9bd8 End Phase Yes/No).
- ov3 event post 0x207fecc (`ldr r6,[r1,r6,lsl#2]` at 0x207ff24) picks the mission script for an
  event (sel 0 battle start, 2 after move, 4 after attack, 8 turn start). Event tables at 0x2100304,
  62 entries each, indexed by mission index ([0x2126810], = title file number - 1).
- Units: list [0x2127834+0x730] -> {array, count}, stride 0xfc; +0x62 flags (2 = destroyed),
  +0x68 side (0x80 bit = hostile), +0x80/0x86/0x8c/0x92 body/L arm/R arm/legs HP.
