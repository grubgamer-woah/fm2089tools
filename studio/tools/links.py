"""Linked copies: story lines the game stores twice, where one English ("master") is used for every copy.

After some mission choices (convoy attack or sniper mission...) the game loads one of two base files that hold
the same dialogue, e.g. MsgLabels_station_04 and MsgLabels_station_06. find() pairs such files and their lines:
lines with the same Japanese are linked (the earlier mission's line is the master), lines that differ only a
little are listed as "similar" so a person decides. project.json keeps the links as {"follower id": "master id"}.
"""
import difflib
import re

# two base files hold the same dialogue when at least this share of the shorter file's lines are the same
PAIR_SHARE = 0.5
# lines this alike (difflib ratio of the Japanese) are offered as similar, not linked
SIMILAR = 0.7
# what a follower takes from its master
SHARED = ('en', 'mtl', 'edited', 'done')
STORY_FILE = re.compile(r'^MsgLabels_(station|tactics)_\d')


def same_text(e):
    """What two lines must share to use one English: the speaker and the words. Whether the name sits on its own
    line is the Studio's to add (Catalog.full_text), and line breaks and spaces are left out (the English has its own)."""
    return f"{e.get('speaker') or ''}\0" + re.sub(r'\s+', '', e.get('body', e['jp']))


def find(entries):
    """Return (links {follower: master}, similar [(follower, master, ratio)]) for the catalog's entries."""
    files = {}
    for e in entries:
        if STORY_FILE.match(e['file']) and 'index' in e:
            files.setdefault(e['file'], []).append(e)
    for es in files.values():
        es.sort(key=lambda e: e['index'])
    names = sorted(files)
    links, similar = {}, []
    for n, a in enumerate(names):
        for b in names[n+1:]:
            if a.split('_')[1] != b.split('_')[1]:
                continue
            ea, eb = files[a], files[b]
            ja, jb = [same_text(e) for e in ea], [same_text(e) for e in eb]
            sm = difflib.SequenceMatcher(None, ja, jb, autojunk=False)
            ops = sm.get_opcodes()
            same = sum(i2-i1 for op, i1, i2, _, _ in ops if op == 'equal')
            if same < PAIR_SHARE * min(len(ja), len(jb)):
                continue
            for op, i1, i2, j1, j2 in ops:
                if op == 'equal':
                    for i, j in zip(range(i1, i2), range(j1, j2)):
                        if ja[i].strip('\0') and eb[j]['id'] not in links:
                            links[eb[j]['id']] = links.get(ea[i]['id'], ea[i]['id'])
                elif op == 'replace':
                    for i, j in zip(range(i1, i2), range(j1, j2)):
                        r = difflib.SequenceMatcher(None, ja[i], jb[j], autojunk=False).ratio()
                        if r >= SIMILAR:
                            similar.append((eb[j]['id'], ea[i]['id'], round(r, 2)))
    return links, similar


def followers(links, master):
    return [f for f, m in links.items() if m == master]


def sync(project, master):
    """Copy the master's English and flags onto every line that follows it."""
    src = project.entries.get(master, {})
    changed = []
    for f in followers(project.links, master):
        cur = {k: v for k, v in project.entries.get(f, {}).items() if k not in SHARED}
        cur.update({k: src[k] for k in SHARED if k in src})
        if cur != project.entries.get(f, {}):
            changed.append(f)
        if cur:
            project.entries[f] = cur
        else:
            project.entries.pop(f, None)
    return changed


def seed(catalog, project):
    """First run with links: link every same-Japanese copy; the master's English wins.

    Returns [(line, line whose English won, the losing English)] where the two differed; the losing English
    goes in its line's note. A person's edit beats machine translation, otherwise the master wins."""
    found, _ = find(catalog.entries)
    differed = []
    for f, m in found.items():
        old, new = project.entries.get(f, {}).get('en'), project.entries.get(m, {}).get('en')
        fe, me = project.entries.get(f, {}), project.entries.get(m, {})
        if old is not None and (new is None or (fe.get('edited') and not me.get('edited'))):
            # only the copy is translated, or only the copy was edited by a person: its English becomes the master's
            if new is not None and new != old:
                differed.append((m, f, new))
                me['note'] = (me.get('note', '') + '\n' if me.get('note') else '') + 'English before linking: ' + new.replace('\n', ' / ')
            project.entries[m] = {**{k: v for k, v in me.items() if k not in SHARED},
                                  **{k: v for k, v in fe.items() if k in SHARED}}
        elif old != new and old is not None:
            differed.append((f, m, old))
            # keep the copy's own English in its note, so nothing typed is lost
            p = project.entries[f]
            p['note'] = (p.get('note', '') + '\n' if p.get('note') else '') + 'English before linking: ' + old.replace('\n', ' / ')
    project.links = dict(found)
    for m in sorted(set(found.values())):
        sync(project, m)
    return differed
