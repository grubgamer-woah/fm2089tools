// FM2089 Online Studio: the desktop Studio's own page (studio/app.js, copied by dev/sync-studio.mjs) running in
// the browser, with its /api/... requests answered from the shared Firestore database instead of the Python server.
// Everything the team sees is the Studio's; this file adds sign-in, the team list, live updates from other people,
// pack uploads and the script download, and leaves out building (no ROM here).
//
// Database: meta/access (team), meta/script (pack date and layout), meta/font, meta/portraits, meta/speakers
// (names and portraits), meta/project (settings, credits), files/{file} (one per game text file: its entries and,
// per line, en / note / done / mtl / edited / hidden, the last uploaded text and who changed it), history, presence.
import * as fb from './firebase.js';
import { firebaseConfig } from './firebase-config.js';

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const fmt = n => Number(n).toLocaleString('en-US');
const when = t => { const d = t?.toDate ? t.toDate() : null; return d ? d.toLocaleString([], {dateStyle: 'medium', timeStyle: 'short'}) : 'just now'; };
const FIELDS = ['en', 'note', 'done', 'mtl', 'edited', 'hidden'];
const O = {files: {}, byId: {}, speakers: {}, project: {}, presence: {}, claims: {}, started: false};
// Everyone shows up under the username they picked (meta/access usernames), never their Google name
const uname = email => (O.access?.usernames || {})[email] || '';
const nm = r => (r && (uname(r.e) || r.n)) || 'Someone';
const cleanName = v => String(v || '').replace(/\s+/g, ' ').trim();
const nameProblem = v => !v ? 'Pick a username.' : v.length > 24 ? 'Keep the username to 24 characters or fewer.'
  : /[@<>]/.test(v) ? 'A username can\'t contain @, < or >.' : '';

const params = new URLSearchParams(location.search);
const app = fb.initializeApp(firebaseConfig);
const auth = fb.getAuth(app);
const emulator = params.has('emulator');
const db = emulator ? fb.initializeFirestore(app, {})
  : fb.initializeFirestore(app, {localCache: fb.persistentLocalCache({tabManager: fb.persistentMultipleTabManager()})});
if (emulator) {
  fb.connectAuthEmulator(auth, `http://${location.hostname}:9099`, {disableWarnings: true});
  fb.connectFirestoreEmulator(db, location.hostname, 8080);
}
const ref = (...path) => fb.doc(db, ...path);
const now = () => fb.serverTimestamp();

// ---------- page frame: sign-in screen and the online buttons ----------

const gate = document.createElement('section');
gate.className = 'notice gate';
$('main').prepend(gate);
function showGate(html) { document.body.classList.add('gated'); gate.hidden = false; gate.innerHTML = html; }
function hideGate() { document.body.classList.remove('gated'); gate.hidden = true; }

// building needs the ROM; mission titles, TSV, fonts and importing scripts are not wanted online (Upload pack brings the Studio's script)
// (hidden rather than removed: the Studio's code still looks them up)
for (const id of ['#build', '#restart', '#fonts', '#export-web', '#export', '#titles', '#import', '#import-multi']) $(id).style.display = 'none';
$('#stat-icons').closest('label').style.display = 'none';
$('#export-script').title = 'Download every line changed online since the last upload as a script .md; load it in the desktop Studio with Import script';
// no footer text online; the Studio's code still writes the project path into #project-path
$('footer').innerHTML = '<span id="project-path" hidden></span>';
$('footer').hidden = true;
const actions = $('header .actions');
actions.insertAdjacentHTML('afterbegin', '<span id="online" class="online" aria-label="Who is online"></span>');
actions.insertAdjacentHTML('beforeend', `<button id="review" title="Accept, change or reject the team's suggested changes" hidden>Review</button>
  <button id="inbox" title="What happened to the changes you suggested">Inbox</button>
  <button id="recent" title="The latest changes anyone made">Recent changes</button>
  <button id="team" title="Who can see and edit the script" hidden>Team</button>
  <button id="upload" title="Upload the Online pack the desktop Studio saves" hidden>Upload pack</button>
  <button id="signout" title="Sign out">Sign out</button>`);
document.body.insertAdjacentHTML('beforeend', '<input id="pack-file" type="file" accept=".json,application/json" hidden>');

if (firebaseConfig.projectId === 'PASTE-HERE') {
  showGate('<h2>Not set up yet</h2><p>Paste the Firebase project\'s settings into <code>public/firebase-config.js</code> and deploy again (see online/README.md).</p>');
} else {
  fb.onAuthStateChanged(auth, user => user ? signedIn(user) : signedOut());
}

function signedOut() {
  showGate(`<h2>Sign in</h2><p>The script is only open to the translation team. Sign in with the Google account the team admin added.</p>
    <p><button id="signin" class="primary">Sign in with Google</button></p>`);
  $('#signin').onclick = () => (emulator && params.get('as') ? emulatorSignIn(params.get('as'))
    : fb.signInWithPopup(auth, new fb.GoogleAuthProvider())).catch(err => alert('Sign-in failed: ' + err.message));
}

// Testing only (?emulator&as=name@example.com with the Firebase emulators running): a made-up Google account
function emulatorSignIn(email) {
  const token = JSON.stringify({sub: email, email, email_verified: true, name: email.split('@')[0]});
  return fb.signInWithCredential(auth, fb.GoogleAuthProvider.credential(token));
}

$('#signout').onclick = async () => { await leave(); await fb.signOut(auth); location.reload(); };

async function signedIn(user) {
  O.user = user; O.email = (user.email || '').toLowerCase(); O.name = '';
  $('#base').textContent = `Signed in as ${O.email}`;
  let access;
  try {
    access = await fb.getDoc(ref('meta', 'access'));
  } catch {
    askForAccess();
    return;
  }
  if (!access.exists()) {
    showGate(`<h2>New editor</h2><p>Nobody runs this editor yet. As the first person here you can become its admin: you pick who else
      can see and edit the script, and you upload the script from the desktop Studio.</p>
      <form id="claim-form" class="request-form"><label>Your username (what the team sees instead of your Google name)<input id="claim-name" maxlength="24" required></label>
      <p><button class="primary">Make me the admin (${esc(O.email)})</button> <button type="button" id="out">Sign out</button></p></form>`);
    $('#out').onclick = () => fb.signOut(auth);
    $('#claim-form').onsubmit = async ev => {
      ev.preventDefault();
      const name = cleanName($('#claim-name').value), bad = nameProblem(name);
      if (bad) return alert(bad);
      await fb.setDoc(ref('meta', 'access'), {admins: [O.email], editors: [], names: {[O.email]: name}, usernames: {[O.email]: name}});
      signedIn(user);
    };
    return;
  }
  O.access = access.data();
  O.isAdmin = O.access.admins.includes(O.email);
  // reviewers (and admins) change the script directly and review everyone else's suggestions
  O.canReview = O.isAdmin || (O.access.reviewers || []).includes(O.email);
  $('#team').hidden = $('#upload').hidden = !O.isAdmin;
  $('#review').hidden = !O.canReview;
  if (!uname(O.email)) { pickUsername(user); return; }
  O.name = uname(O.email);
  $('#base').innerHTML = `Signed in as ${meLink()}`;
  listen();
}

// Team members who have no username yet (everyone added before usernames, or added straight from the Team list) pick one first
function pickUsername(user) {
  showGate(`<h2>Pick a username</h2><p>The team sees this name next to your changes, suggestions and claims, instead of your Google name.
    You can change it later by clicking your name in the list of who is online, at the top right.</p>
    <form id="name-form" class="request-form"><label>Username<input id="name-new" maxlength="24" required></label>
    <p><button class="primary">Save</button> <button type="button" id="out">Sign out</button></p></form>`);
  $('#out').onclick = () => fb.signOut(auth);
  $('#name-form').onsubmit = async ev => {
    ev.preventDefault();
    if (await saveUsername($('#name-new').value)) signedIn(user);
  };
}

// one call writes both maps: usernames (shown) and names (the Team list), so the Google name stored there before is replaced
async function saveUsername(value) {
  const name = cleanName(value), bad = nameProblem(name);
  if (bad) { alert(bad); return false; }
  const taken = Object.entries(O.access?.usernames || {}).find(([e, n]) => e !== O.email && n.toLowerCase() === name.toLowerCase());
  if (taken) { alert('Someone on the team already uses that username.'); return false; }
  try {
    await fb.updateDoc(ref('meta', 'access'), new fb.FieldPath('usernames', O.email), name, new fb.FieldPath('names', O.email), name);
  } catch (err) { alert('Could not save the username: ' + err.message); return false; }
  O.access = {...O.access, usernames: {...(O.access.usernames || {}), [O.email]: name}};
  O.name = name;
  return true;
}

// your own name (in the list of who is online) is a link that changes your username
const meLink = () => `<a href="#" class="me-name" title="Click to change your username">${esc(O.name)}</a>`;
document.addEventListener('click', ev => { if (ev.target.closest('.me-name')) { ev.preventDefault(); renameMe(); } });
async function renameMe() {
  if (!O.access || !O.name) return;
  const v = prompt('Your username (what the team sees next to your work):', O.name);
  if (v === null || cleanName(v) === O.name) return;
  if (await saveUsername(v)) {
    if (O.showBase) O.showBase(); else $('#base').innerHTML = `Signed in as ${meLink()}`;
    heartbeat(); renderPresence();
  }
}

// ---------- asking to join: accessRequests/{uid}, answered by an admin from their inbox ----------

function askForAccess() {
  const mine = ref('accessRequests', O.user.uid);
  fb.onSnapshot(mine, snap => {
    const r = snap.exists() ? snap.data() : null;
    if (r?.status === 'approved') { location.reload(); return; }
    const out = '<button id="out">Use another account</button>';
    if (r?.status === 'pending') {
      showGate(`<h2>Request sent</h2><p>You asked to join as <b>${r.role === 'reviewers' ? 'a reviewer' : 'an editor'}</b>
        with the username <b>${esc(r.n)}</b> (signed in as <b>${esc(O.email)}</b>). The team admin sees it in their inbox. This page opens the script by itself once they approve it.</p>
        <p><button id="cancel-request">Cancel the request</button> ${out}</p>`);
      $('#cancel-request').onclick = () => fb.deleteDoc(mine);
    } else {
      showGate(`<h2>No access yet</h2><p>You are signed in as <b>${esc(O.email)}</b>, which is not on the team list.
        ${r?.status === 'declined' ? `<br><b>The admin declined your last request${r.answer ? `: "${esc(r.answer)}"` : ''}.</b> You can ask again.` : ''}</p>
        <form id="request-form" class="request-form">
          <label>Username (what the team sees instead of your Google name)<input id="request-name" maxlength="24" required value="${esc(r?.n || '')}"></label>
          <label>Role you would like<select id="request-role"><option value="editors">Editor: suggest changes for review</option>
            <option value="reviewers">Reviewer: review suggestions and edit directly</option></select></label>
          <label>Note to the admin (optional)<textarea id="request-msg" rows="3" placeholder="Who you are, what you would like to work on"></textarea></label>
          <p><button class="primary">Request access</button> ${out}</p></form>`);
      $('#request-form').onsubmit = async ev => {
        ev.preventDefault();
        const name = cleanName($('#request-name').value), bad = nameProblem(name);
        if (bad) return alert(bad);
        await fb.setDoc(mine, {uid: O.user.uid, e: O.email, n: name, role: $('#request-role').value, msg: $('#request-msg').value.trim(),
          status: 'pending', t: now()}).catch(err => alert(err.message));
      };
    }
    $('#out').onclick = () => fb.signOut(auth);
  }, () => {});
}

// admins: requests waiting for an answer
function listenRequests() {
  if (!O.isAdmin) return;
  fb.onSnapshot(fb.query(fb.collection(db, 'accessRequests'), fb.where('status', '==', 'pending')), snap => {
    O.requests = snap.docs.map(d => ({ref: d.ref, ...d.data()}));
    renderCounts();
  }, () => {});
}

function requestsHtml() {
  const list = (O.isAdmin && O.requests) || [];
  if (!list.length) return '';
  return `<h4>Asking to join the team</h4><div class="merge-list">${list.map((r, i) => `<div class="merge-item unseen">
    <div class="merge-head"><b>${esc(r.n)} <code>${esc(r.e)}</code></b><span>${esc(when(r.t))}</span></div>
    ${r.msg ? `<p class="review-said">${esc(r.msg)}</p>` : ''}
    <div class="team-add"><label>Role<select id="q${i}-role">${ROLES.slice().reverse().map(([k, w]) => `<option value="${k}"${k === r.role ? ' selected' : ''}>${w}</option>`).join('')}</select></label>
      <label>Note (optional, shown if you decline)<input id="q${i}-note"></label>
      <button id="q${i}-yes" class="primary">Approve</button><button id="q${i}-no">Decline</button></div></div>`).join('')}</div>`;
}

function wireRequests() {
  ((O.isAdmin && O.requests) || []).forEach((r, i) => {
    $(`#q${i}-yes`).onclick = async () => {
      const role = $(`#q${i}-role`).value, a = O.access;
      const next = Object.fromEntries(ROLES.map(([k]) => [k, (a[k] || []).filter(x => x !== r.e)]));
      next[role].push(r.e);
      try {
        await fb.updateDoc(ref('meta', 'access'), 'admins', next.admins, 'reviewers', next.reviewers, 'editors', next.editors,
                           new fb.FieldPath('names', r.e), r.n, new fb.FieldPath('usernames', r.e), r.n);
        await fb.updateDoc(r.ref, {status: 'approved', role, answeredBy: O.name, answeredAt: now()});
      } catch (err) { alert(err.message); }
      $('#inbox').click();
    };
    $(`#q${i}-no`).onclick = async () => {
      await fb.updateDoc(r.ref, {status: 'declined', answer: $(`#q${i}-note`).value.trim(), answeredBy: O.name, answeredAt: now()});
      $('#inbox').click();
    };
  });
}

// ---------- live data from the database ----------

function listen() {
  listenRequests();
  fb.onSnapshot(ref('meta', 'access'), snap => {
    if (!snap.exists()) return;
    O.access = snap.data();
    const was = O.canReview;
    O.isAdmin = O.access.admins.includes(O.email);
    O.canReview = O.isAdmin || (O.access.reviewers || []).includes(O.email);
    if (uname(O.email)) O.name = uname(O.email);
    $('#team').hidden = $('#upload').hidden = !O.isAdmin;
    $('#review').hidden = !O.canReview;
    if (was !== undefined && was !== O.canReview) alert('Your role on the team changed. The page will reload.') || location.reload();
  });
  fb.onSnapshot(ref('meta', 'script'), async snap => {
    if (!snap.exists()) {
      showGate(O.isAdmin
        ? `<h2>Upload the script</h2><p>In the desktop Studio, click <b>Online pack</b>: it saves <code>FM2089 online script.json</code> in its
           exports folder. Upload that file here and the team can start editing.</p><p><button id="gate-upload" class="primary">Upload pack</button></p>`
        : '<h2>No script yet</h2><p>The team admin has not uploaded the script yet. This page fills in by itself once they do.</p>');
      if (O.isAdmin) $('#gate-upload').onclick = () => $('#pack-file').click();
      return;
    }
    const meta = snap.data();
    if (meta.version !== 2) {
      showGate(`<h2>Upload the script again</h2><p>The script here came from an older Online pack. ${O.isAdmin
        ? 'Save a new one with the desktop Studio\'s <b>Online pack</b> button and upload it.</p><p><button id="gate-upload" class="primary">Upload pack</button></p>'
        : 'The team admin needs to upload a new one.</p>'}`);
      if (O.isAdmin) $('#gate-upload').onclick = () => $('#pack-file').click();
      return;
    }
    O.meta = meta; O.layout = JSON.parse(meta.layout);
    // the lines the game stores twice (links.py in the Studio): from the online pack, else from links.json
    if (!Object.keys(O.layout.links || {}).length) {
      try { const j = await (await fetch('links.json')).json(); O.layout.links = j.links; O.layout.similar = j.similar; }
      catch (err) { console.warn('links.json', err.message); }
    }
    if (!O.font) {
      const [font, portraits] = await Promise.all([fb.getDoc(ref('meta', 'font')), fb.getDoc(ref('meta', 'portraits'))]);
      O.font = JSON.parse(font.data().json); O.portraits = JSON.parse(portraits.data().json);
      O.fontWidths = O.font.glyphs.map(([w]) => w);
    }
    $('#progress-note')?.remove();
    if (!O.listening) listenScript();
  });
  fb.onSnapshot(fb.collection(db, 'presence'), snap => {
    snap.docChanges().forEach(ch => ch.type === 'removed' ? delete O.presence[ch.doc.id] : (O.presence[ch.doc.id] = ch.doc.data()));
    renderPresence();
  });
  heartbeat(); setInterval(heartbeat, 60000);
  addEventListener('pagehide', leave);
}

function listenScript() {
  O.listening = true;
  let first = true;
  fb.onSnapshot(ref('meta', 'speakers'), snap => {
    O.speakers = snap.exists() ? snap.data() : {};
    if (O.started) liveSpeakers();
  });
  fb.onSnapshot(ref('meta', 'project'), snap => { O.project = snap.exists() ? snap.data() : {}; });
  // suggestions waiting for review (everyone's), and your own after review (for the inbox)
  fb.onSnapshot(fb.query(fb.collection(db, 'suggestions'), fb.where('status', '==', 'pending')), snap => {
    const touched = new Set(Object.values(O.pending || {}).map(x => x.kind + '\t' + x.id));
    O.pending = Object.fromEntries(snap.docs.map(d => [d.id, d.data()]));
    for (const x of Object.values(O.pending)) touched.add(x.kind + '\t' + x.id);
    renderCounts();
    if (O.started && O.wrapped) livePending(touched);
  });
  fb.onSnapshot(fb.query(fb.collection(db, 'suggestions'), fb.where('uid', '==', O.user.uid)), snap => {
    O.mine = snap.docs.map(d => ({ref: d.ref, ...d.data()})).filter(x => x.status !== 'pending');
    renderCounts();
  });
  fb.onSnapshot(fb.collection(db, 'files'), snap => {
    const changed = new Set(), reviewedChanged = new Set();
    snap.docChanges().forEach(ch => {
      if (ch.type === 'removed') { delete O.files[ch.doc.id]; return; }
      const data = ch.doc.data(), old = O.files[ch.doc.id];
      O.files[ch.doc.id] = data;
      for (const e of data.entries) O.byId[e.id] = {e, file: ch.doc.id};
      if (old) for (const e of data.entries) if (FIELDS.some(f => (old[f] || {})[e.id] !== (data[f] || {})[e.id])) changed.add(e.id);
      if (old) for (const e of data.entries) if (!(old.reviewed || {})[e.id] !== !(data.reviewed || {})[e.id]) reviewedChanged.add(e.id);
    });
    $('#saved').textContent = snap.metadata.hasPendingWrites ? 'Saving…' : $('#saved').textContent;
    if (first) { first = false; startStudio(); return; }
    if (O.started) { liveEntries(changed); liveReviewed(reviewedChanged); }
  });
}

// the Studio's entry (project.json style) for one line, from its file document
function entryOf(id) {
  const d = O.files[O.byId[id].file], out = {};
  for (const f of FIELDS) { const v = (d[f] || {})[id]; if (v !== undefined && v !== '') out[f] = v; }
  return out;
}
// the done / mtl / edited / hidden flags the line had in the last upload (stored as their JSON, joined by commas)
function seedFlagsOf(id) {
  const s = (O.files[O.byId[id].file].seedFlags || {})[id];
  if (!s) return {};
  const [done, mtl, edited, hidden] = JSON.parse(`[${s}]`);
  return {done, mtl, edited, hidden};
}
const seedOf = (id, field = 'en') => (O.files[O.byId[id].file][field === 'en' ? 'seed' : 'seedNote'] || {})[id] || '';
// Parts & items lists the one-line part and item names (MsgLabels_parts_menu_*) before their help texts and stat lists
const helpLast = e => /^MsgLabels_parts_help_/.test(e.file || e.id) ? 1 : 0;
const allEntries = () => groupParts(Object.values(O.files).flatMap(d => d.entries).sort((a, b) => helpLast(a) - helpLast(b) || a.pos - b.pos));
// What you see: the shared script with your own suggestions still waiting for review laid over it
// (an admin's changes go straight into the script, so an admin sees just the script)
const mySuggestion = (kind, id) => (O.pending || {})[suggestionId(kind, id)];
function viewOf(id) {
  const s = mySuggestion('entry', id);
  return s ? projectSet(entryOf(id), s.change) : entryOf(id);
}
const projectMap = () => Object.fromEntries(Object.keys(O.byId).map(id => [id, viewOf(id)]).filter(([, p]) => Object.keys(p).length));
function overlay(kind, field) {
  const out = {...(O.speakers[field] || {})};
  for (const x of Object.values(O.pending || {})) if (x.uid === O.user.uid && x.kind === kind) { if (x.change.value) out[x.id] = x.change.value; else delete out[x.id]; }
  return out;
}
const speakerMap = () => overlay('speaker', 'en');
const faceMap = () => overlay('face', 'faces');
const credits = () => ({...O.layout.credits.default, ...(mySuggestion('credits', '')?.change.value || O.project.credits || {})});

// ---------- the Studio's page ----------

function startStudio() {
  hideGate();
  if (O.started) return;
  O.started = true;
  const s = document.createElement('script');
  s.src = 'studio/app.js';
  s.onload = wrapStudio;
  document.body.appendChild(s);
}

// the Studio's functions are globals of studio/app.js; a few get an online twist here
function wrapStudio() {
  const studioRenderEditor = window.renderEditor;
  window.renderEditor = function () { studioRenderEditor(); onlineEditorInfo(); };
  const studioProgress = window.progress;
  window.progress = function () { studioProgress(); reviewMeter(); };
  window.exportScript = exportScript;
  O.wrapped = true;
  const studioSave = window.save;
  // after a save, one history item for what changed
  window.save = async function (explicit, clearing) {
    const id = S.current, before = {...(S.project[id] || {})};
    const ok = await studioSave(explicit, clearing);
    if (ok && S.current === id) onlineEditorInfo();
    if (ok && O.canReview) for (const f of ['en', 'note']) if ((before[f] || '') !== ((S.project[id] || {})[f] || '')) history(id, f, before[f] || '', (S.project[id] || {})[f] || '');
    return ok;
  };
  // claims: line numbers and a tag on each claimed row, and the Claims tab
  const studioRowEl = window.rowEl;
  window.rowEl = function (e) {
    const b = studioRowEl(e), badge = reviewedBadge(e) + claimBadge(e) + partsBadge(e);
    if (badge) b.querySelector('.meta span:last-child').insertAdjacentHTML('afterbegin', badge + ' ');
    return b;
  };
  claimsTab();
  namesTab();
  // the Studio writes "ROM: …" there once its page has loaded; say who is signed in instead
  const base = () => { $('#base').innerHTML = `Signed in as ${meLink()} · script uploaded ${esc(O.meta.made)}${O.meta.uploaded ? ' by ' + esc(nm(O.meta.uploaded)) : ''}`; };
  const wait = setInterval(() => { if (S.entries.length) { clearInterval(wait); base(); numberLines(); buildParts(); clonesFilter(); if (O.isAdmin) renderTabs(); listenClaims(); reviewSetup().then(partsNotMtl).then(menuNamesCaps).then(linkCopies).then(copyTags).catch(err => console.warn('review setup', err.message)); reviewMeter(); } }, 200);
  base();
  O.showBase = base;
  renderPresence();
}

// Someone else saved lines: show them, unless you are typing in that line (then offer theirs)
function liveEntries(changed) {
  if (!changed.size) return;
  for (const id of changed) {
    const p = viewOf(id), mine = S.project[id] || {};
    if (JSON.stringify(p) === JSON.stringify(mine)) continue;
    if (Object.keys(p).length) S.project[id] = p; else delete S.project[id];
    if (id === S.current) {
      if (!S.dirty) { renderEditor(); scheduleCheck(0); }
      else offerTheirs(id);
    }
    refreshRow(id);
  }
  renderTabsCounts();
}

function liveSpeakers() {
  const sp = speakerMap(), fc = faceMap();
  if (JSON.stringify(sp) === JSON.stringify(S.speakers) && JSON.stringify(fc) === JSON.stringify(S.faces)) return;
  S.speakers = sp; S.faces = fc;
  renderRows();
  if (S.current && !S.dirty) { renderEditor(); scheduleCheck(0); }
}

function offerTheirs(id) {
  const by = (O.files[O.byId[id].file].by || {})[id], p = S.project[id] || {};
  let box = $('#live-note');
  if (!box) { $('#editor h2').insertAdjacentHTML('afterend', '<div id="live-note" class="live"></div>'); box = $('#live-note'); }
  box.innerHTML = `${esc(nm(by))} saved this line while you were typing:<pre>${esc(p.en || '(no English)')}</pre>
    <button id="take-theirs">Use their text</button> or press <b>Save entry</b> to keep yours.`;
  $('#take-theirs').onclick = () => { S.dirty = false; renderEditor(); scheduleCheck(0); };
}

// the online lines under the editor's heading (redrawn on their own when suggestions or claims change)
function onlineEditorInfo() {
  const id = S.current;
  if (!id || !O.byId[id] || !$('#editor .sub')) return;
  document.querySelectorAll('#editor .online-info').forEach(el => el.remove());
  const by = (O.files[O.byId[id].file].by || {})[id];
  const others = Object.entries(O.presence).filter(([uid, p]) => uid !== O.user.uid && p.id === id && fresh(p)).map(([, p]) => nm(p));
  const seed = seedOf(id), en = (S.project[id] || {}).en || '';
  $('#editor .sub').insertAdjacentHTML('afterend', `<div class="online-info"><div class="sub online-sub">${by ? `Last changed online by ${esc(nm(by))}, ${esc(when(by.t))}` : 'Not changed online yet'}
    ${others.length ? ` · <b>Also on this line now: ${others.map(esc).join(', ')}</b>` : ''}
    ${en !== seed ? ` · <a href="#" id="show-seed">Last upload from the Studio</a>` : ''} · <a href="#" id="line-history">History</a></div>
    ${partsInfo(id)}${lineSuggestions(id)}${claimInfo(id)}</div>`);
  // no Done box online (the team asked); it stays in the page hidden because the Studio's save reads it
  $('#done')?.closest('label').style.setProperty('display', 'none');
  if (id !== O.lastOpened) { O.lastOpened = id; autoReview(id); }
  reviewedBox(id);
  lockEditor(id);
  for (const b of document.querySelectorAll('[data-withdraw]')) b.onclick = () => withdraw(b.dataset.withdraw);
  $('#review-line')?.addEventListener('click', () => renderReview(id));
  $('#show-seed')?.addEventListener('click', ev => { ev.preventDefault(); showJob(`<h3>${esc(id)}: last upload from the Studio</h3><div class="merge-text">${esc(seed || '(no English)')}</div>`); });
  $('#line-history').onclick = ev => { ev.preventDefault(); lineHistory(id); };
  heartbeat();
}

// ---------- the Studio's /api requests, answered here ----------

const studioFetch = window.fetch.bind(window);
window.fetch = async (input, opts = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url, location.href);
  if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) return studioFetch(input, opts);
  let body = opts.body;
  if (typeof body === 'string' && body.startsWith('{')) body = JSON.parse(body);
  try {
    const [status, data, type] = await handle(url.pathname, url.searchParams, opts.method || 'GET', body);
    if (data instanceof Blob) return new Response(data, {status, headers: {'Content-Type': type}});
    return new Response(JSON.stringify(data), {status, headers: {'Content-Type': 'application/json'}});
  } catch (err) {
    console.error(err);
    return new Response(JSON.stringify({error: err.message}), {status: 500, headers: {'Content-Type': 'application/json'}});
  }
};

// <img src="/api/..."> (portraits, the credits preview) cannot go through fetch, so they are swapped for data URLs
const images = new MutationObserver(list => {
  for (const m of list) {
    const imgs = m.type === 'attributes' ? [m.target] : [...m.addedNodes].flatMap(n => n.nodeType === 1 ? [...(n.tagName === 'IMG' ? [n] : []), ...n.querySelectorAll('img')] : []);
    for (const img of imgs) {
      const src = img.getAttribute('src') || '';
      if (src.startsWith('/api/')) img.src = imageUrl(new URL(src, location.href));
    }
  }
});
images.observe(document.body, {childList: true, subtree: true, attributes: true, attributeFilter: ['src']});

function imageUrl(url) {
  if (url.pathname === '/api/portrait') {
    const b64 = O.portraits[url.searchParams.get('face')];
    return b64 ? 'data:image/png;base64,' + b64 : '';
  }
  if (url.pathname === '/api/credits.png') {
    const cfg = credits(), [script] = creditsCompose(cfg);
    return creditsPng(creditsLines(script || O.layout.credits.base), +(url.searchParams.get('first') || 0), +(url.searchParams.get('count') || 0) || null);
  }
  return '';
}

async function handle(path, q, method, body) {
  switch (path) {
    case '/api/config':
      return [200, {application: 'fm2089-online-studio', started: 0, rom: 'online', rom_problem: null, rom_dir: '',
        groups: O.layout.groups, project: 'the shared online script', author: O.name, screen_width: O.layout.screen_width,
        stat_icons: (O.project.settings || {}).stat_icons ?? true, controls: O.layout.controls}];
    case '/api/catalog':
      return [200, {entries: allEntries(), project: projectMap(), speakers: speakerMap(), default_speakers: O.layout.default_speakers,
        faces: faceMap(), default_faces: O.layout.default_faces, portraits: Object.keys(O.portraits),
        links: O.layout.links || {}, similar: O.layout.similar || []}];
    case '/api/link': return [200, {ok: false, error: 'Lines are linked and unlinked in the PC Studio; its next online pack brings the change here.'}];
    case '/api/font': return [200, O.font];
    case '/api/stamp': case '/api/job': return [200, {}];
    case '/api/check': {
      const r = check(body.id, body.en || '', speakerMap());
      delete r.tokens;
      return [200, r];
    }
    case '/api/entry': return [200, await saveEntry(body)];
    case '/api/speaker': return [200, await saveSpeaker(body)];
    case '/api/credits':
      if (method === 'POST') return [200, await saveCredits(body)];
      return [200, creditsState(credits())];
    case '/api/validate': return [200, {problems: validate()}];
    case '/api/settings': {
      for (const [k, v] of Object.entries(body)) await fb.updateDoc(ref('meta', 'project'), new fb.FieldPath('settings', k), v);
      return [200, {ok: true, settings: {...(O.project.settings || {}), ...body}}];
    }
    case '/api/import/preview': case '/api/import/apply': {
      let plan;
      try { plan = importPlan(body.files); } catch (err) { return [200, {ok: false, error: err.message}]; }
      if (path.endsWith('preview')) return [200, {ok: true, ...plan}];
      const changed = await importApply(plan, body.choices || {});
      return [200, {ok: true, changed, backup: null}];
    }
    default: return [404, {error: 'not available online'}];
  }
}

// ---------- checks (studio_core.Catalog.check and msgcodec, in JavaScript) ----------

function tokens(text) {
  const toks = [], problems = [], [FIRST, LAST, WITH_ARG_LAST] = O.layout.control_range;
  text = text.replace(/\r\n?/g, '\n');
  for (let i = 0; i < text.length;) {
    const ch = text[i];
    if (ch === '\n') { toks.push(['c', 0xE8FF]); i++; continue; }
    if (ch === '«') {
      const end = text.indexOf('»', i + 1);
      if (end < 0) { problems.push('A « tag is not closed with »'); i++; continue; }
      const raw = text.slice(i + 1, end), body = raw.trim().toUpperCase();
      const hex = s => /^[0-9A-F]+$/.test(s) ? parseInt(s, 16) : NaN;
      let ok = false;
      if (body.startsWith('G:')) {
        const g = hex(body.slice(2));
        if (g > 0 && g < O.fontWidths.length) { toks.push(['g', g]); ok = true; }
      } else {
        const [code, ...rest] = body.split(':'), arg = rest.join(':'), cp = hex(code);
        if (cp >= FIRST && cp <= LAST) {
          if (cp <= WITH_ARG_LAST) { if (arg && !isNaN(hex(arg))) { toks.push(['c', cp, hex(arg)]); ok = true; } }
          else if (!arg) { toks.push(['c', cp]); ok = true; }
        }
      }
      if (!ok) problems.push(`Unknown tag «${raw}»`);
      i = end + 1; continue;
    }
    const g = O.font.lookup[ch];
    if (g === undefined) {
      const hint = '“”'.includes(ch) ? ' (use a straight " instead)' : '‘’'.includes(ch) ? " (use a straight ' instead)" : '';
      problems.push(`The game font has no "${ch}"${hint}`);
    } else toks.push(['g', g]);
    i++;
  }
  return [toks, problems];
}

function lineWidths(toks) {
  const widths = []; let w = 0;
  for (const t of toks) {
    if (t[0] === 'g') { const gw = O.fontWidths[t[1]] || 0; w += gw ? gw + O.font.spacing : 0; }
    else if (t[1] === 0xE8FF) { widths.push(w); w = 0; }
  }
  widths.push(w);
  return widths;
}

function fullText(e, text, speakers) {
  if (!e.speaker) return [text, null];
  let name = speakers[e.speaker] || O.layout.default_speakers[e.speaker], warning = null;
  if (!name) { name = e.speaker; warning = `The speaker "${e.speaker}" has no English name yet, so the Japanese name is used`; }
  return [`${name}:` + (e.speaker_own_line ? '\n' : ' ') + text, warning];
}

// the name entry screen takes up to 5 letters, digits or marks; the widest is what the wrap counts
function widestName() {
  if (O.widestName) return O.widestName;
  const keys = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!?.-&'].filter(ch => O.font.lookup[ch] !== undefined);
  const w = ch => lineWidths(tokens(ch)[0])[0];
  O.widestName = keys.length ? keys.reduce((a, b) => w(b) > w(a) ? b : a).repeat(5) : O.layout.hero[1];
  return O.widestName;
}

// Turn spaces into line breaks so that no line is wider than limit (studio_core.wrap_text)
function wrapText(text, start, width, limit) {
  const chars = [...text.split('')]; let pos = 0;
  for (const line of text.split('\n')) {
    let lineStart = pos, last = null;
    const cuts = [];
    for (let i = 0; i < line.length; i++) if (line[i] === ' ') cuts.push(i);
    cuts.push(line.length);
    for (const j of cuts) {
      if (last !== null && width(chars.slice(lineStart, pos + j).join('').replace(/ +$/, '')) > limit) {
        chars[last] = '\n'; lineStart = last + 1; last = null;
      }
      if (j < line.length && pos + j >= start && pos + j > lineStart) last = pos + j;
    }
    pos += line.length + 1;
  }
  return chars.join('');
}

// Story English with line breaks between words wherever the game would break a line mid-word (Catalog.wrap)
function wrap(id, text, speakers) {
  const e = O.byId[id].e;
  if (!text || !O.layout.dialogue_groups.includes(e.group)) return text;
  const [full] = fullText(e, text, speakers), start = full.length - text.length, name = widestName();
  const width = line => lineWidths(tokens(line.split(O.layout.hero[0]).join(name))[0])[0];
  return wrapText(full, start, width, O.layout.text_box_width || e.limit).slice(start);
}

function check(id, text, speakers) {
  text = wrap(id, text, speakers);
  const e = O.byId[id].e, body = text, [hero, heroDefault] = O.layout.hero;
  const [full, speakerWarning] = fullText(e, text, speakers);
  const [toks, errors] = tokens(full);
  const widths = lineWidths(tokens(full.split(hero).join(heroDefault))[0]);
  const warnings = speakerWarning ? [speakerWarning] : [];
  const limit = e.limit, screen = O.layout.screen_width, dialogue = O.layout.dialogue_groups.includes(e.group);
  widths.forEach((w, n) => {
    if (w > screen) errors.push(`Line ${n + 1} is ${w} px, wider than the DS screen (${screen} px)`);
    else if (w > limit) warnings.push(dialogue ? `Line ${n + 1} is ${w} px with no space to break it at; the text box wraps mid-word past ${limit} px`
                                               : `Line ${n + 1} is ${w} px; the widest Japanese line in this file is ${limit} px`);
  });
  // the dialogue box shows the lines a page at a time, so only fixed slots care how many there are
  if (widths.length > e.lines && !dialogue) warnings.push(`${widths.length} lines; the Japanese has ${e.lines}`);
  const jpCodes = [...new Set(e.body.match(/«(?!g:)[^»]+»/g) || [])].sort();
  const enCodes = new Set(body.toUpperCase().match(/«(?!g:)[^»]+»/g) || []);
  const missing = jpCodes.filter(c => !enCodes.has(c.toUpperCase()));
  if (missing.length) warnings.push('Codes from the Japanese are missing: ' + missing.join(' '));
  return {tokens: toks, errors, warnings, widths, limit, full, wrapped: body};
}

function validate() {
  const problems = [], speakers = speakerMap();
  for (const e of allEntries()) {
    const p = S.project[e.id];
    if (!p || p.en === undefined) continue;
    const r = check(e.id, p.en, speakers);
    for (const m of r.errors) problems.push({id: e.id, level: 'error', message: m});
    if (!e.graphic) for (const m of r.warnings) problems.push({id: e.id, level: 'warning', message: m});
  }
  const [, creditProblems] = creditsCompose(credits());
  for (const [level, message] of creditProblems) problems.push({id: 'Credits', level, message});
  return problems;
}

// ---------- saving (studio_core.Project.set and the server's /api/entry and /api/speaker) ----------

function projectSet(cur, {en, note, done, mtl, edited, hidden}) {
  cur = {...cur};
  if (hidden === '') delete cur.hidden; else if (hidden !== undefined && hidden !== null) cur.hidden = !!hidden;
  if (en !== undefined && en !== null && en !== (cur.en || '')) { edited = true; mtl = false; }
  for (const [k, v] of [['mtl', mtl], ['edited', edited]]) { if (v) cur[k] = true; else if (v !== undefined && v !== null) delete cur[k]; }
  if (en !== undefined && en !== null) { if (en === '') delete cur.en; else cur.en = en; }
  if (note !== undefined && note !== null) { if (note === '') delete cur.note; else cur.note = note; }
  if (done !== undefined && done !== null) { if (done) cur.done = true; else delete cur.done; }
  return cur;
}

// the changes to write for lines whose new entry is `after`
function entryUpdates(id, after, args, who = {n: O.name, e: O.email}) {
  const before = entryOf(id);
  let changed = false;
  for (const f of FIELDS) {
    if (JSON.stringify(before[f]) === JSON.stringify(after[f])) continue;
    args.push(new fb.FieldPath(f, id), after[f] === undefined ? fb.deleteField() : after[f]);
    changed = true;
  }
  if (changed) args.push(new fb.FieldPath('by', id), {...who, t: now()});
  return changed;
}

async function saveEntry(data) {
  const id = data.id;
  if (!O.byId[id]) return {error: `unknown entry ${id}`};
  if (data.en) data = {...data, en: wrap(id, data.en, speakerMap())};
  let res = {errors: [], warnings: [], widths: []};
  if (data.en) { res = check(id, data.en, speakerMap()); delete res.tokens; }
  if (res.errors.length && !data.force) return {ok: false, ...res};
  const lock = lockedBy(id);
  if (lock) return {ok: false, errors: [`${nm(lock)} claimed this line until ${until(lock)}; only they and admins can change it`], warnings: [], widths: []};
  const statLock = statLockError(id, data.en);
  if (statLock) return {ok: false, errors: [statLock], warnings: [], widths: []};
  const e = O.byId[id].e;
  const hidden = !('hidden' in data) ? undefined : !!data.hidden === !!e.unused ? '' : data.hidden;
  const after = projectSet(viewOf(id), {en: data.en, note: data.note, done: data.done, mtl: data.mtl, edited: data.edited, hidden});
  if (!O.canReview) { await suggestEntry(id, after); return {ok: true, entry: after, ...res}; }
  const files = updatesByFile([[id, after], ...linkedLines(id, after)]);
  if (files.length) {
    if (files.length === 1) await fb.updateDoc(ref('files', files[0][0]), ...files[0][1]);
    else { const batch = fb.writeBatch(db); for (const [file, args] of files) batch.update(ref('files', file), ...args); await batch.commit(); }
    autoReview(id);
  }
  return {ok: true, entry: after, ...res};
}

async function saveSpeaker(data) {
  const jp = data.jp;
  if ('face' in data) {
    const face = data.face || '';
    if (face && face !== '-' && !O.portraits[face]) return {ok: false, errors: [`unknown portrait ${face}`]};
    if (!O.canReview) { await suggest('face', jp, face, (O.speakers.faces || {})[jp] || ''); return {ok: true, faces: faceMap()}; }
    const old = (O.speakers.faces || {})[jp] || '';
    await fb.updateDoc(ref('meta', 'speakers'), new fb.FieldPath('faces', jp), face || fb.deleteField());
    history(jp, 'face', old, face);
    const faces = faceMap(); if (face) faces[jp] = face; else delete faces[jp];
    return {ok: true, faces};
  }
  const en = (data.en || '').trim();
  if (en) { const [, problems] = tokens(en); if (problems.length) return {ok: false, errors: problems}; }
  if (!O.canReview) { await suggest('speaker', jp, en, (O.speakers.en || {})[jp] || ''); return {ok: true, speakers: speakerMap()}; }
  const old = (O.speakers.en || {})[jp] || '';
  await fb.updateDoc(ref('meta', 'speakers'), new fb.FieldPath('en', jp), en || fb.deleteField(),
                     new fb.FieldPath('by', jp), {n: O.name, e: O.email, t: now()});
  history(jp, 'speaker', old, en);
  const speakers = speakerMap(); if (en) speakers[jp] = en; else delete speakers[jp];
  return {ok: true, speakers};
}

function history(id, field, old, value, who = O.name) {
  if (old === value) return;
  fb.addDoc(fb.collection(db, 'history'), {id, field, old, new: value, n: who, e: O.email, t: now()}).catch(() => {});
}

// ---------- credits (credits.py in JavaScript) ----------

function creditsSettings(cfg) {
  cfg = {...O.layout.credits.default, ...cfg};
  cfg.roles = (cfg.roles || []).map(r => ({role: String(r.role ?? ''), names: String(r.names ?? '')}));
  return cfg;
}
function plain(text) {
  text = text.replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/…/g, '...');
  return [...text].map(c => c.charCodeAt(0) < 128 ? c : (c.normalize('NFKD').replace(/[^\x00-\x7f]/g, '') || c)).join('');
}
const escapeCredits = t => t.replace(/</g, '\0lt\x01').replace(/>/g, '\0gt\x01').replace(/\0/g, '<').replace(/\x01/g, '>');
function teamLines(cfg) {
  const lines = [];
  if (cfg.title.trim()) lines.push([cfg.title.trim(), true]);
  if (cfg.group.trim()) lines.push([cfg.group.trim(), false]);
  const roles = cfg.roles.map(r => [r.role.trim(), r.names.split(/\r\n|\r|\n/).map(n => n.trim()).filter(Boolean)]).filter(([, n]) => n.length);
  if (!roles.length) return [];
  for (const [role, names] of roles) {
    lines.push(['', false]);
    if (role) lines.push([role, true]);
    for (const n of names) lines.push([cfg.capitals ? n.toUpperCase() : n, false]);
  }
  return lines.map(([t, h]) => [plain(t), h]);
}
const teamScript = cfg => teamLines(cfg).map(([t, h]) => (h && t ? '<color 1>' : '') + escapeCredits(t) + '<br>').join('\r\n');
function insertAt(script, cfg) {
  if (cfg.position === 'start') {
    let m = /^<color 1>Executive Producer/m.exec(script);
    if (m) return m.index;
    m = /^(?!<comment|<totaltime|<bgm|<img|<br>|\s*$).*<br>.*$/m.exec(script);
    return m ? m.index + m[0].length + 2 : 0;
  }
  for (const rx of [/^Copyright<br>/m, /^<bgm stop>/m, /^<end>/m]) { const m = rx.exec(script); if (m) return m.index; }
  return script.length;
}
function creditsLines(script) {
  const out = []; let cur = '', color = 0;
  for (const part of script.replace(/<comment\b[^>]*>/g, '').split(/(<[^<>]*>)/)) {
    if (!part.startsWith('<')) { cur += part.replace(/[\r\n]/g, ''); continue; }
    const tag = part.slice(1, -1).split(/\s+/).filter(Boolean), name = (tag[0] || '').toLowerCase();
    if (name === 'br') { out.push([cur.trim(), color]); cur = ''; color = 0; }
    else if (name === 'color' && tag.length > 1 && /^\d+$/.test(tag[1])) color = +tag[1];
    else if (name === 'lt' || name === 'gt') cur += name === 'lt' ? '<' : '>';
  }
  return out;
}
function creditsCompose(cfg) {
  const base = O.layout.credits.base, width = O.layout.credits.width;
  let script = cfg.script ? cfg.script : base;
  const team = teamScript(cfg);
  if (team) { const at = insertAt(script, cfg); script = script.slice(0, at) + team + '\r\n' + '<br>\r\n<br>\r\n' + script.slice(at); }
  if (script === base) return [null, []];
  const problems = [];
  creditsLines(script).forEach(([text], i) => {
    const bad = [...new Set([...text].filter(c => !(c.charCodeAt(0) >= 32 && c.charCodeAt(0) < 127)))].sort();
    if (bad.length) problems.push(['error', `Credits line ${i + 1} "${text}": the credits font has no ${bad.join(' ')}`]);
    if (text.length > width) problems.push(['error', `Credits line ${i + 1} "${text}" is ${text.length} characters; ${width} fit across the screen`]);
  });
  return [script, problems];
}
function creditsState(cfg) {
  cfg = creditsSettings(cfg);
  const [script, problems] = creditsCompose(cfg), base = O.layout.credits.base;
  const roll = creditsLines(script || base), team = teamLines(cfg).map(([t]) => t);
  let at = null;
  if (team.length) for (let i = 0; i < roll.length; i++) if (team.every((t, k) => roll[i + k] && roll[i + k][0] === t)) { at = i; break; }
  return {credits: cfg, positions: O.layout.credits.positions, script: cfg.script || base, edited_script: !!cfg.script,
    lines: roll.length, team_at: at, team_lines: team.length, width: O.layout.credits.width, changed: script !== null,
    problems: problems.map(([level, message]) => ({level, message}))};
}
async function saveCredits(data) {
  const cfg = creditsSettings(credits());
  for (const k of ['position', 'title', 'group', 'capitals', 'roles', 'script']) if (k in data) cfg[k] = data[k];
  if (!(cfg.position in O.layout.credits.positions)) cfg.position = O.layout.credits.default.position;
  if (cfg.script === O.layout.credits.base) cfg.script = null;
  if (!O.canReview) {
    await suggest('credits', '', cfg, O.project.credits || {});
    return {ok: true, ...creditsState(cfg)};
  }
  await fb.setDoc(ref('meta', 'project'), {credits: cfg, creditsBy: {n: O.name, e: O.email, t: now()}}, {merge: true});
  O.project = {...O.project, credits: cfg};
  history('Credits', 'credits', '', 'changed');
  return {ok: true, ...creditsState(cfg)};
}
function creditsPng(roll, first, count) {
  const c = O.layout.credits, W = c.width * 8;
  if (!O.staffTiles) O.staffTiles = Uint8Array.from(atob(c.tiles), ch => ch.charCodeAt(0));
  roll = count ? roll.slice(first, first + count) : roll.slice(first);
  const cv = document.createElement('canvas'); cv.width = W; cv.height = Math.max(1, roll.length) * 16;
  const ctx = cv.getContext('2d'), img = ctx.createImageData(cv.width, cv.height);
  for (let i = 3; i < img.data.length; i += 4) img.data[i] = 255;
  roll.forEach(([text, color], row) => {
    const pal = c.palettes[color ? 1 : 0], x0 = Math.floor((W - text.length * 8) / 2);
    [...text].forEach((ch, k) => {
      const g = ch.charCodeAt(0) - 32;
      if (g < 0 || g >= 96) return;
      for (let y = 0; y < 16; y++) for (let x = 0; x < 8; x++) {
        const tile = (Math.floor(g / 16) * 2 + (y >> 3)) * 16 + g % 16, b = O.staffTiles[tile * 32 + (y % 8) * 4 + (x >> 1)];
        const v = x & 1 ? b >> 4 : b & 15, X = x0 + k * 8 + x;
        if (!v || X < 0 || X >= W) continue;
        const o = ((row * 16 + y) * W + X) * 4;
        img.data[o] = pal[v][0]; img.data[o + 1] = pal[v][1]; img.data[o + 2] = pal[v][2];
      }
    });
  });
  ctx.putImageData(img, 0, 0);
  return cv.toDataURL('image/png');
}

// ---------- importing scripts into the shared script (scriptio.py in JavaScript) ----------

const KINDS = {en: 'English', note: 'note', done: 'done', hidden: 'hidden', speaker: 'name', face: 'portrait', credits: 'credits'};
const ENTRY_KINDS = ['en', 'note', 'done', 'hidden'];
const HEAD_SPEAKER = 'Speaker name: ', HEAD_FACE = 'Portrait: ', HEAD_CREDITS = 'Closing credits';
const BLOCK_RX = /^(Japanese|(?:Old|New) (?:English|note|done|hidden|name|portrait|credits)):\s*$/;

// flags and credits as text, the same way scriptio.py writes them: done is 'Done' or '', hidden 'Hidden', 'Shown'
// or '' (the Studio decides), credits the Credits settings as JSON with sorted keys ('' = the game's own)
const flagText = (kind, p) => kind === 'done' ? (p.done ? 'Done' : '') : p.hidden === true ? 'Hidden' : p.hidden === false ? 'Shown' : '';
const sortKeys = v => Array.isArray(v) ? v.map(sortKeys) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sortKeys(v[k])])) : v;
function creditsText(cfg) {
  if (!cfg || !Object.keys(cfg).length) return '';
  cfg = {...O.layout.credits.default, ...cfg};
  cfg.roles = (cfg.roles || []).map(r => ({role: String(r.role ?? ''), names: String(r.names ?? '')}));
  return JSON.stringify(sortKeys(cfg), null, 1);
}
const FENCE_RX = /^(~{3,}|`{3,})\s*\w*\s*$/;
const keyOf = k => k.join('\t');

function current([kind, name]) {
  if (kind === 'en' || kind === 'note') return (S.project[name] || {})[kind] || '';
  if (kind === 'done' || kind === 'hidden') return flagText(kind, S.project[name] || {});
  if (kind === 'credits') return creditsText(mySuggestion('credits', '')?.change.value || O.project.credits);
  return ((kind === 'speaker' ? S.speakers : S.faces) || {})[name] || '';
}

function parseMd(text) {
  const changes = [], lines = text.replace(/\r\n?/g, '\n').replace(/^﻿/, '').split('\n');
  let head = null, found = {};
  const flush = () => {
    if (!head) return;
    const kinds = {entry: [['English', 'en'], ['note', 'note'], ['done', 'done'], ['hidden', 'hidden']], speaker: [['name', 'speaker']],
      face: [['portrait', 'face']], credits: [['credits', 'credits']]}[head[0]];
    for (const [word, kind] of kinds) if ('New ' + word in found) changes.push([[kind, head[1]], found['Old ' + word] ?? null, found['New ' + word]]);
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('## ')) {
      flush();
      const title = line.slice(3).trim(); found = {};
      head = title.startsWith(HEAD_SPEAKER) ? ['speaker', title.slice(HEAD_SPEAKER.length)]
        : title.startsWith(HEAD_FACE) ? ['face', title.slice(HEAD_FACE.length)] : title === HEAD_CREDITS ? ['credits', ''] : ['entry', title];
      continue;
    }
    const m = BLOCK_RX.exec(line);
    if (m && head && i + 1 < lines.length && FENCE_RX.test(lines[i + 1])) {
      const f = FENCE_RX.exec(lines[i + 1])[1];
      let j = i + 2;
      while (j < lines.length && lines[j].trim() !== f) j++;
      found[m[1]] = lines.slice(i + 2, j).join('\n');
      i = j;
    }
  }
  flush();
  return changes;
}

function valuesOf(data) {
  const out = [];
  for (const [sid, p] of Object.entries(data.entries || {})) {
    for (const f of ['en', 'note']) if (p[f]) out.push([[f, sid], null, p[f]]);
    for (const f of ['done', 'hidden']) if (flagText(f, p)) out.push([[f, sid], null, flagText(f, p)]);
  }
  if (creditsText(data.credits)) out.push([['credits', ''], null, creditsText(data.credits)]);
  for (const [kind, field] of [['speaker', 'speakers'], ['face', 'faces']]) for (const [jp, v] of Object.entries(data[field] || {})) if (v) out.push([[kind, jp], null, v]);
  return out;
}

// a tab-separated file (Python's csv rules: quoted fields may hold tabs, newlines and "" for a quote)
function tsvRows(text) {
  const rows = []; let row = [], field = '', quoted = false, i = 0, start = true;
  text = text.replace(/^﻿/, '');
  while (i < text.length) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i += 2; continue; }
      if (c === '"') { quoted = false; i++; continue; }
      field += c; i++; continue;
    }
    if (c === '"' && start) { quoted = true; start = false; i++; continue; }
    if (c === '\t') { row.push(field); field = ''; start = true; i++; continue; }
    if (c === '\n' || c === '\r') { row.push(field); rows.push(row); row = []; field = ''; start = true; i += c === '\r' && text[i + 1] === '\n' ? 2 : 1; continue; }
    field += c; start = false; i++;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function tsvChanges(text) {
  const changes = [], speakers = speakerMap();
  for (const row of tsvRows(text)) {
    if (!row.length || row[0] === 'stringID') continue;
    const sid = row[0].trim();
    if (!O.byId[sid]) { changes.push([['en', sid], null, '']); continue; }
    const e = O.byId[sid].e;
    let en = row.length > 1 ? row[1] : '';
    const speakerEn = row.length > 5 && e.speaker ? row[5] : '';
    if (e.speaker) {
      for (const prefix of [e.speaker + '：', e.speaker + ':', (speakerEn || speakers[e.speaker] || '\0') + ':']) {
        if (en.startsWith(prefix)) { en = en.slice(prefix.length).replace(/^ +/, ''); if (en.startsWith('\n') && e.speaker_own_line) en = en.slice(1); break; }
      }
    }
    if (en === e.jp || en === e.body) en = '';
    const note = row.length > 3 ? row[3] : '';
    if (en) changes.push([['en', sid], null, en]);
    if (note) changes.push([['note', sid], null, note]);
    if (e.speaker && speakerEn) changes.push([['speaker', e.speaker], null, speakerEn]);
  }
  return changes;
}

function parseScript(text) {
  const body = text.replace(/^[﻿ \r\n]+/, '');
  if (body.startsWith('{')) return valuesOf(JSON.parse(body));
  if (body.startsWith('# FM2089 script changes') || body.slice(0, 5000).includes('\n## ')) return parseMd(text);
  return tsvChanges(text);
}

function importPlan(files) {
  const order = new Map(allEntries().map((e, i) => [e.id, i])), rank = {speaker: 0, face: 1, en: 2, note: 2, done: 2, hidden: 2, credits: 3};
  const sortKey = k => [rank[k[0]], ENTRY_KINDS.includes(k[0]) ? (order.get(k[1]) ?? order.size) : 0, k[1], Math.max(0, ENTRY_KINDS.indexOf(k[0]))];
  const cmp = (a, b) => { const x = sortKey(a), y = sortKey(b); for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1; return 0; };
  const offers = new Map(), unknown = new Set();
  for (const {name, text} of files) {
    let changes;
    try { changes = parseScript(text); } catch (err) { throw new Error(`${name}: ${err.message}`); }
    for (const [key, old, value] of changes) {
      if (ENTRY_KINDS.includes(key[0]) && !O.byId[key[1]]) { unknown.add(key[1]); continue; }
      if (value !== current(key)) {
        const k = keyOf(key);
        if (!offers.has(k)) offers.set(k, {key, list: []});
        offers.get(k).list.push([name, old, value]);
      }
    }
  }
  const auto = [], conflicts = [];
  for (const {key, list} of [...offers.values()].sort((a, b) => cmp(a.key, b.key))) {
    const cur = current(key), options = new Map();
    for (const [name, , value] of list) { if (!options.has(value)) options.set(value, []); options.get(value).push(name); }
    const stale = list.filter(([, old]) => old !== null && old !== cur).map(([name]) => name);
    const item = {key, kind: KINDS[key[0]], name: key[1], current: cur};
    if (ENTRY_KINDS.includes(key[0]) && O.byId[key[1]]) { const e = O.byId[key[1]].e; item.jp = e.body; item.speaker = e.speaker || ''; }
    if (options.size === 1 && !stale.length) {
      const [[value, names]] = options;
      auto.push({...item, new: value, files: names});
    } else {
      let why = options.size > 1 ? 'These files change it in different ways.' : `Someone changed this line too, after ${stale.join(', ')} was made.`;
      if (stale.length && options.size > 1) why += ` It was also changed after ${stale.join(', ')} was made.`;
      conflicts.push({...item, why, options: [...options].map(([value, names]) => ({value, files: names}))});
    }
  }
  return {auto, conflicts, unknown: [...unknown].sort()};
}

async function importApply(plan, choices) {
  const picks = [...plan.auto.map(i => [i.key, i.new])];
  for (const item of plan.conflicts) {
    const pick = choices[keyOf(item.key)];
    if (Number.isInteger(pick) && pick >= 0 && pick < item.options.length) picks.push([item.key, item.options[pick].value]);
  }
  const perFile = {}, speakerArgs = [];
  const pending = {};
  let creditsPick;
  for (const [[kind, name], value] of picks) {
    if (ENTRY_KINDS.includes(kind)) {
      const before = pending[name] || viewOf(name);
      const change = kind === 'done' ? {done: value === 'Done'} : kind === 'hidden' ? {hidden: {Hidden: true, Shown: false}[value] ?? ''} : {[kind]: value};
      pending[name] = projectSet(before, change);
    } else if (kind === 'credits') {
      creditsPick = value ? JSON.parse(value) : {};
    } else {
      speakerArgs.push(new fb.FieldPath(kind === 'speaker' ? 'en' : 'faces', name), value || fb.deleteField());
    }
  }
  if (!O.canReview) {
    for (const [id, after] of Object.entries(pending)) await suggestEntry(id, after);
    for (const [[kind, name], value] of picks) {
      if (kind === 'speaker') await suggest('speaker', name, value, (O.speakers.en || {})[name] || '');
      if (kind === 'face') await suggest('face', name, value, (O.speakers.faces || {})[name] || '');
    }
    if (creditsPick) await suggest('credits', '', creditsPick, O.project.credits || {});
    return picks.length;
  }
  for (const [id, after] of Object.entries(pending)) entryUpdates(id, after, perFile[O.byId[id].file] ||= []);
  const writes = Object.entries(perFile).filter(([, args]) => args.length);
  for (let i = 0; i < writes.length; i += 20) {
    const batch = fb.writeBatch(db);
    for (const [file, args] of writes.slice(i, i + 20)) batch.update(ref('files', file), ...args);
    await batch.commit();
  }
  if (speakerArgs.length) await fb.updateDoc(ref('meta', 'speakers'), ...speakerArgs);
  if (creditsPick) await fb.setDoc(ref('meta', 'project'), {credits: creditsPick, creditsBy: {n: O.name, e: O.email, t: now()}}, {merge: true});
  history('Import', 'import', '', `${picks.length} changes imported`);
  return picks.length;
}

// ---------- Export script: the lines changed online since the last upload, as the Studio's script .md ----------

function fence(text) { const runs = (text.match(/~{3,}/g) || []).map(r => r.length); return '~'.repeat(Math.max(2, ...runs) + 1); }
function block(label, text) { const f = fence(text); return [`${label}:`, f + 'text', ...(text ? [text] : []), f, '']; }
const stamp = () => { const d = new Date(), p = n => String(n).padStart(2, '0'); return [`${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`, `${p(d.getHours())}${p(d.getMinutes())}`, `${p(d.getHours())}:${p(d.getMinutes())}`]; };

function changesMd() {
  const out = []; let count = 0;
  const pairs = [['Speaker name: ', 'name', O.speakers.seed || {}, O.speakers.en || {}], ['Portrait: ', 'portrait', O.speakers.facesSeed || {}, O.speakers.faces || {}]];
  for (const [head, word, seed, cur] of pairs) for (const jp of Object.keys({...seed, ...cur}).sort()) {
    if ((seed[jp] || '') === (cur[jp] || '')) continue;
    out.push('---', '', `## ${head}${jp}`, '', ...block(`Old ${word}`, seed[jp] || ''), ...block(`New ${word}`, cur[jp] || ''));
    count++;
  }
  for (const e of allEntries()) {
    const parts = [], p = entryOf(e.id), seedFlags = seedFlagsOf(e.id);
    for (const [field, word] of [['en', 'English'], ['note', 'note'], ['done', 'done'], ['hidden', 'hidden']]) {
      const old = field === 'en' || field === 'note' ? seedOf(e.id, field) : flagText(field, seedFlags);
      const cur = field === 'en' || field === 'note' ? p[field] || '' : flagText(field, p);
      if (old !== cur) { parts.push(...block(`Old ${word}`, old), ...block(`New ${word}`, cur)); count++; }
    }
    if (!parts.length) continue;
    out.push('---', '', `## ${e.id}`, '');
    if (e.speaker) out.push(`Speaker: ${e.speaker} (${(O.speakers.en || {})[e.speaker] || O.layout.default_speakers[e.speaker] || 'no English name'})`, '');
    out.push(...block('Japanese', e.body || ''), ...parts);
  }
  const oldCredits = creditsText(O.project.creditsSeed), newCredits = creditsText(O.project.credits);
  if (oldCredits !== newCredits) {
    out.push('---', '', `## ${HEAD_CREDITS}`, '', ...block('Old credits', oldCredits), ...block('New credits', newCredits));
    count++;
  }
  const [day, , clock] = stamp();
  const head = ['# FM2089 script changes', '', '- From: the online script', `- Exported: ${day} ${clock}`,
    `- Changes since: the online script's last upload (${O.meta.made})`, `- Changes: ${count}`, '',
    'Load this file with **Import script** (or several at once with **Import multiple**) in the FM2089 Translation Studio.',
    'Only the "New" blocks are read in; "Old" is what the sender started from, so the Studio can tell when both of you changed a line.',
    'An empty done block means not marked done; an empty hidden block means the Studio decides whether the line is in the game.', ''];
  return [[...head, ...out].join('\n').trimEnd() + '\n', count];
}

async function exportScript() {
  if (S.dirty && !(await save(true))) return;
  const [text, count] = changesMd();
  if (!count) { showJob(`<h3>Nothing to export</h3><p>No line differs from the last upload from the Studio (${esc(O.meta.made)}).</p>`); return; }
  const [day, time] = stamp(), name = `FM2089 online script - ${day} ${time}.md`;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], {type: 'text/markdown'})); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  showJob(`<h3 class="ok">Script exported</h3><p>${fmt(count)} change${count === 1 ? '' : 's'} since the last upload from the Studio (${esc(O.meta.made)}),
    downloaded as <code>${esc(name)}</code>. In the desktop Studio, click <b>Import script</b> and pick it: lines you also changed there since that
    upload are shown so you can pick which text to keep. Then build the patch as usual.</p>`);
}

// ---------- suggestions: team members' changes wait for an admin's review ----------
// suggestions/{uid~kind~id}: one per person and line (or speaker, portrait, the credits); change = what they want,
// base = what the script had when they asked. An admin accepts it (maybe after editing it) or rejects it, with a note
// the author reads in their inbox.

const suggestionId = (kind, id, uid = O.user.uid) => `${uid}~${kind}~${encodeURIComponent(id)}`;
const ENTRY_FIELDS = ['en', 'note', 'done', 'hidden'];
const fieldValue = (f, p) => f === 'done' ? !!p.done : f === 'hidden' ? (p.hidden === undefined ? '' : p.hidden) : p[f] || '';
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

async function suggestEntry(id, after) {
  const now_ = entryOf(id), change = {}, base = {};
  for (const f of ENTRY_FIELDS) if (!same(fieldValue(f, after), fieldValue(f, now_))) { change[f] = fieldValue(f, after); base[f] = fieldValue(f, now_); }
  const sid = suggestionId('entry', id);
  if (!Object.keys(change).length) { if (O.pending[sid]) await fb.deleteDoc(ref('suggestions', sid)); return; }
  await fb.setDoc(ref('suggestions', sid), {uid: O.user.uid, e: O.email, n: O.name, kind: 'entry', id, file: O.byId[id].file, change, base, status: 'pending', t: now()});
}

async function suggest(kind, id, value, base) {
  const sid = suggestionId(kind, id);
  if (same(value || '', base || '') || (kind === 'credits' && creditsText(value) === creditsText(base))) {
    if (O.pending[sid]) await fb.deleteDoc(ref('suggestions', sid));
    return;
  }
  await fb.setDoc(ref('suggestions', sid), {uid: O.user.uid, e: O.email, n: O.name, kind, id, change: {value}, base: {value: base}, status: 'pending', t: now()});
}

async function withdraw(sid) {
  if (!confirm('Withdraw this suggestion? The line goes back to the shared script\'s text.')) return;
  await fb.deleteDoc(ref('suggestions', sid));
}

// a suggested value as words
function shown(f, v) {
  if (f === 'done') return v ? 'Marked done' : 'Not marked done';
  if (f === 'hidden') return v === true ? 'Not in game (hidden)' : v === false ? 'In game' : 'Studio decides';
  return v;
}
const FIELD_WORDS = {en: 'English', note: 'Note', done: 'Done', hidden: 'In game', value: ''};

function lineSuggestions(id) {
  const list = Object.entries(O.pending || {}).filter(([, x]) => x.kind === 'entry' && x.id === id);
  if (!list.length) return '';
  return `<div class="suggestions">${list.map(([sid, x]) => {
    const what = Object.entries(x.change).map(([f, v]) => `<div><small>${FIELD_WORDS[f]}</small>${textBox(String(shown(f, v)), 'new')}</div>`).join('');
    return x.uid === O.user.uid
      ? `<div class="suggestion mine"><b>Your suggestion is waiting for review.</b> You see it here; the rest of the team sees the shared text until an admin accepts it.
         <button data-withdraw="${esc(sid)}">Withdraw</button></div>`
      : `<div class="suggestion"><b>${esc(nm(x))} suggested</b> <span class="muted">${esc(when(x.t))}</span>${what}</div>`;
  }).join('')}${O.canReview && list.some(([, x]) => x.uid !== O.user.uid) ? '<button id="review-line" class="primary">Review this line</button>' : ''}</div>`;
}

function livePending(touched) {
  let speakers = false;
  for (const key of touched) {
    const [kind, id] = key.split('\t');
    if (kind === 'speaker' || kind === 'face') { speakers = true; continue; }
    if (kind !== 'entry' || !O.byId[id]) continue;
    const p = viewOf(id);
    if (!same(p, S.project[id] || {})) { if (Object.keys(p).length) S.project[id] = p; else delete S.project[id]; refreshRow(id); }
    if (id === S.current) { if (S.dirty) onlineEditorInfo(); else { renderEditor(); scheduleCheck(0); } }
  }
  if (speakers) liveSpeakers();
  renderTabsCounts();
}

function renderCounts() {
  const waiting = Object.values(O.pending || {}), mineWaiting = waiting.filter(x => x.uid === O.user?.uid).length;
  const unseen = (O.mine || []).filter(x => !x.seen).length;
  const review = waiting.filter(x => x.uid !== O.user?.uid).length;
  $('#review').textContent = review ? `Review (${fmt(review)})` : 'Review';
  $('#review').classList.toggle('primary', !!review);
  const asks = (O.isAdmin && O.requests || []).length;
  $('#inbox').textContent = unseen + asks ? `Inbox (${fmt(unseen + asks)} new)` : mineWaiting ? `Inbox (${fmt(mineWaiting)} waiting)` : 'Inbox';
  $('#inbox').classList.toggle('primary', !!(unseen + asks));
}

function suggestionTitle(x) {
  if (x.kind === 'entry') return O.byId[x.id] ? `<a href="#" data-goto="${esc(x.id)}">${esc(x.id)}</a>` : esc(x.id);
  if (x.kind === 'credits') return 'Closing credits';
  return `${x.kind === 'speaker' ? 'Speaker name' : 'Portrait'}: ${esc(x.id)}`;
}
const faceImg = f => f && f !== '-' && O.portraits[f] ? `<img class="face" alt="${esc(f)}" src="data:image/png;base64,${O.portraits[f]}">` : `<span class="muted">${f === '-' ? 'No portrait' : 'Default portrait'}</span>`;
function creditsSummary(cfg) {
  if (!cfg || !Object.keys(cfg).length) return "The game's own credits";
  cfg = creditsSettings(cfg);
  return teamLines(cfg).map(([t]) => t).join('\n') || '(no team section)';
}
function currentOf(x) {
  if (x.kind === 'entry') { const p = entryOf(x.id); return Object.fromEntries(Object.keys(x.change).map(f => [f, fieldValue(f, p)])); }
  if (x.kind === 'speaker') return {value: (O.speakers.en || {})[x.id] || ''};
  if (x.kind === 'face') return {value: (O.speakers.faces || {})[x.id] || ''};
  return {value: O.project.credits || {}};
}

// ---------- the admin's review ----------

$('#review').onclick = () => renderReview();
function renderReview(onlyId) {
  const order = new Map(allEntries().map((e, i) => [e.id, i]));
  const rank = x => x.kind === 'entry' ? order.get(x.id) ?? 1e9 : x.kind === 'credits' ? 2e9 : -1;
  const items = Object.entries(O.pending || {}).filter(([, x]) => x.uid !== O.user.uid && (!onlyId || x.id === onlyId))
    .sort(([, a], [, b]) => rank(a) - rank(b) || (a.t?.toMillis?.() || 0) - (b.t?.toMillis?.() || 0));
  if (!items.length) { showJob('<h3>Review</h3><p>No suggestions are waiting for review.</p>'); return; }
  const shownItems = items.slice(0, 60);
  showJob(`<h3>Review: ${fmt(items.length)} suggestion${items.length === 1 ? '' : 's'}</h3>
    <p>Accept puts the suggestion into the shared script (edit the text first to change it). Reject leaves the script as it is.
    Either way the author sees your answer and note in their inbox.</p>
    ${onlyId ? '' : `<div class="buttons"><button id="accept-all">Accept all ${fmt(items.length)} as suggested</button></div>`}
    <div class="merge-list">${shownItems.map(([sid, x], i) => reviewItem(sid, x, i)).join('')}</div>
    ${items.length > shownItems.length ? `<p class="muted">…and ${fmt(items.length - shownItems.length)} more after you review these.</p>` : ''}`);
  wireGoto();
  shownItems.forEach(([sid, x], i) => {
    $(`#r${i}-accept`).onclick = () => decide(sid, x, i, true).then(() => renderReview(onlyId)).catch(err => alert(err.message));
    $(`#r${i}-reject`).onclick = () => decide(sid, x, i, false).then(() => renderReview(onlyId)).catch(err => alert(err.message));
  });
  $('#accept-all')?.addEventListener('click', async () => {
    if (!confirm(`Accept all ${items.length} suggestions exactly as suggested?`)) return;
    $('#accept-all').disabled = true;
    for (const [sid, x] of items) await decide(sid, x, null, true);
    renderReview();
  });
}

function reviewItem(sid, x, i) {
  const cur = currentOf(x), stale = !same(cur, x.base) && !(x.kind === 'credits' && creditsText(cur.value) === creditsText(x.base.value));
  let body = '';
  if (x.kind === 'entry') {
    const e = O.byId[x.id]?.e;
    if (e) body += `<div class="merge-jp">${e.speaker ? `<span class="speaker">${esc(e.speaker)}</span> ` : ''}${esc(e.body)}</div>`;
    for (const [f, v] of Object.entries(x.change)) {
      body += `<div class="review-field"><small>${FIELD_WORDS[f]}</small><div class="merge-pair">${textBox(String(shown(f, cur[f])))}`;
      body += f === 'en' || f === 'note' ? `<textarea id="r${i}-${f}" rows="${Math.max(2, String(v).split('\n').length + 1)}">${esc(v)}</textarea>` : textBox(String(shown(f, v)), 'new');
      body += '</div></div>';
    }
  } else if (x.kind === 'speaker') {
    body = `<div class="merge-pair">${textBox(cur.value)}<input id="r${i}-value" value="${esc(x.change.value)}"></div>`;
  } else if (x.kind === 'face') {
    body = `<div class="merge-pair"><div>${faceImg(cur.value)}</div><div>${faceImg(x.change.value)}</div></div>`;
  } else {
    body = `<div class="merge-pair">${textBox(creditsSummary(cur.value))}${textBox(creditsSummary(x.change.value), 'new')}</div>
      <p class="muted">Team section of the closing credits: now, and as suggested.</p>`;
  }
  return `<div class="merge-item review-item"><div class="merge-head"><b>${suggestionTitle(x)}</b><span>${esc(nm(x))}, ${esc(when(x.t))}</span></div>
    ${stale ? '<p class="warn-text">The shared script changed after this was suggested; the left side is what it has now.</p>' : ''}
    ${body}
    <label class="review-note">Note to ${esc(nm(x))} (optional)<input id="r${i}-note" placeholder="Why you accepted, changed or rejected it"></label>
    <div class="buttons"><button id="r${i}-accept" class="primary">Accept</button><button id="r${i}-reject">Reject</button></div></div>`;
}

// i = the item's place in the review window (null: accept as suggested, with no note)
async function decide(sid, x, i, accept) {
  const note = i === null ? '' : $(`#r${i}-note`).value.trim();
  const reviewed = {reviewNote: note, reviewer: {n: O.name, e: O.email}, reviewedAt: now(), seen: false};
  const batch = fb.writeBatch(db);
  if (!accept) {
    batch.update(ref('suggestions', sid), {...reviewed, status: 'rejected'});
    await batch.commit();
    return;
  }
  const final = {...x.change};
  if (i !== null) for (const f of ['en', 'note', 'value']) {
    const box = $(`#r${i}-${f}`);
    if (box && typeof final[f] === 'string') final[f] = f === 'value' ? box.value.trim() : box.value;
  }
  const modified = !same(final, x.change), who = `${nm(x)} (accepted by ${O.name})`;
  if (x.kind === 'entry') {
    const c = O.byId[x.id] && S.byId[x.id] ? claimOf(S.byId[x.id]) : null;
    if (c && c.uid !== x.uid && !O.isAdmin) throw new Error(`${nm(c)} claimed ${x.id}; only they and admins can change it, so only an admin can accept this.`);
    if (final.en) {
      const errors = check(x.id, final.en, speakerMap()).errors;
      if (errors.length && !confirm(`${x.id} has problems:\n${errors.join('\n')}\n\nAccept it anyway?`)) throw new Error('Not accepted.');
    }
    const statLock = statLockError(x.id, final.en);
    if (statLock) throw new Error(`${x.id}: ${statLock}`);
    const before = entryOf(x.id), after = projectSet(before, final);
    for (const [file, args] of updatesByFile([[x.id, after], ...linkedLines(x.id, after)], {n: nm(x), e: x.e, ok: O.name})) batch.update(ref('files', file), ...args);
    for (const f of ['en', 'note']) if (f in final) history(x.id, f, before[f] || '', after[f] || '', who);
  } else if (x.kind === 'speaker' || x.kind === 'face') {
    if (x.kind === 'speaker' && final.value) { const [, problems] = tokens(final.value); if (problems.length) throw new Error(problems.join('\n')); }
    const field = x.kind === 'speaker' ? 'en' : 'faces';
    batch.update(ref('meta', 'speakers'), new fb.FieldPath(field, x.id), final.value || fb.deleteField(),
                 ...(x.kind === 'speaker' ? [new fb.FieldPath('by', x.id), {n: nm(x), e: x.e, ok: O.name, t: now()}] : []));
    history(x.id, x.kind, (O.speakers[field] || {})[x.id] || '', final.value, who);
  } else {
    batch.set(ref('meta', 'project'), {credits: final.value, creditsBy: {n: nm(x), e: x.e, ok: O.name, t: now()}}, {merge: true});
    history('Credits', 'credits', '', 'changed', who);
  }
  batch.update(ref('suggestions', sid), {...reviewed, status: modified ? 'modified' : 'accepted', final});
  await batch.commit();
  if (x.kind === 'entry') autoReview(x.id);
}

// ---------- your inbox: what happened to your suggestions ----------

const STATUS_WORDS = {accepted: 'Accepted', modified: 'Accepted with changes', rejected: 'Rejected'};
$('#inbox').onclick = () => {
  const waiting = Object.entries(O.pending || {}).filter(([, x]) => x.uid === O.user.uid);
  const done = [...(O.mine || [])].sort((a, b) => (b.reviewedAt?.toMillis?.() || 0) - (a.reviewedAt?.toMillis?.() || 0)).slice(0, 150);
  const values = (x, change) => x.kind === 'face' ? faceImg(change.value) : x.kind === 'credits' ? textBox(creditsSummary(change.value))
    : Object.entries(change).map(([f, v]) => `${FIELD_WORDS[f] ? `<small>${FIELD_WORDS[f]}</small>` : ''}${textBox(String(shown(f, v)))}`).join('');
  showJob(`<h3>Inbox</h3>${requestsHtml()}
    ${O.isAdmin && O.requests?.length ? '<h4>Your suggestions</h4>' : ''}
    ${done.length ? `<div class="merge-list">${done.map(x => `<div class="merge-item${x.seen ? '' : ' unseen'}">
      <div class="merge-head"><b>${suggestionTitle(x)}</b><span><span class="badge status-${x.status}">${STATUS_WORDS[x.status] || esc(x.status)}</span>
        ${esc(x.reviewer ? nm(x.reviewer) : '')}, ${esc(when(x.reviewedAt))}</span></div>
      ${x.reviewNote ? `<p class="review-said"><b>Note:</b> ${esc(x.reviewNote)}</p>` : ''}
      ${x.status === 'modified' ? `<div class="merge-pair"><div><small>You suggested</small>${values(x, x.change)}</div><div><small>Went in as</small>${values(x, x.final)}</div></div>`
        : `<div><small>You suggested</small>${values(x, x.change)}</div>`}</div>`).join('')}</div>` : '<p>Nothing has been reviewed yet.</p>'}
    ${waiting.length ? `<p class="muted">${fmt(waiting.length)} of your suggestion${waiting.length === 1 ? ' is' : 's are'} waiting for review:
      ${waiting.slice(0, 40).map(([, x]) => suggestionTitle(x)).join(', ')}${waiting.length > 40 ? '…' : ''}</p>` : ''}`);
  wireGoto();
  wireRequests();
  for (const x of done) if (!x.seen) fb.updateDoc(x.ref, {seen: true}).catch(() => {});
};

// ---------- Parts & items: clones, shared model names on stat lines, and the Name check page ----------
// Part names (MsgLabels_parts_menu_*) with the same Japanese are one group: the first is the primary, the rest are
// clones (a Wanzer's left arm, right arm, body and legs mostly share a name). Stat lines (MsgLabels_parts_help_*)
// are grouped by the model name before «g:24» (or before "："): the first is the primary, the rest clones. Clones are
// hidden unless "Show clones" is ticked. Saving a part name copies it to its clones; saving a stat line may change
// only its model name, and the new name goes to every stat line of that model. The stats themselves are locked.
const isNameLine = e => e.group === 'parts' && /^MsgLabels_parts_menu_/.test(e.file);
const isStatLine = e => e.group === 'parts' && /^MsgLabels_parts_help_/.test(e.file);
const partType = e => e.file.replace(/^MsgLabels_parts_(menu|help)_/, '');
const PART_WORDS = {arm: 'arm', body: 'body', leg: 'legs', shoulder: 'shoulder', grip: 'hand weapon', bp: 'backpack', cp: 'computer',
  ig: 'built-in weapon', ip: 'built-in melee', item: 'item', d: 'other'};
function statKey(jp) {
  const l = jp.split('\n')[0];
  return (l.includes('«g:24»') ? l.split('«g:24»')[0] : l.split('：')[0]).trim();
}
// a stat line's English as [model name, the rest], following where its Japanese puts the name; null if it can't
function splitStat(en, jp) {
  if (typeof en !== 'string') return null;
  const l = jp.split('\n')[0], mark = l.includes('«g:24»') ? '«g:24»' : l.includes('：') ? ':' : null;
  if (!mark) return null;
  const i = en.split('\n')[0].indexOf(mark);
  return i < 0 ? null : [en.slice(0, i), en.slice(i)];
}
function partsKey(e) {
  if (!e.jp.trim() || e.unused) return null;
  if (isNameLine(e)) return 'n:' + e.jp;
  if (isStatLine(e)) { const k = statKey(e.jp); return k && k !== 'ダミー' ? 's:' + k : null; }
  return null;
}
// list order: every clone right after its primary
function groupParts(list) {
  const first = {}, rank = new Map();
  list.forEach((e, i) => { const k = e.group === 'parts' ? partsKey(e) : null; if (k && !(k in first)) first[k] = i; rank.set(e, k ? first[k] : i); });
  return list.map((e, i) => [e, i]).sort((a, b) => rank.get(a[0]) - rank.get(b[0]) || a[1] - b[1]).map(([e]) => e);
}
function buildParts() {
  const P = {groupOf: {}, members: {}, cloneOf: {}};
  for (const e of S.entries) {
    if (e.group !== 'parts') continue;
    const k = partsKey(e);
    if (!k) continue;
    P.groupOf[e.id] = k;
    (P.members[k] ||= []).push(e.id);
  }
  for (const ids of Object.values(P.members)) for (const id of ids.slice(1)) P.cloneOf[id] = ids[0];
  O.parts = P;
}
const jpOf = id => O.byId[id].e.jp;
const enOf = id => { const p = entryOf(id); return p.en !== undefined ? p.en : O.byId[id].e.english ? jpOf(id) : undefined; };

// A stat line may only change its model name
function statLockError(id, en) {
  const e = O.byId[id]?.e;
  if (!e || !isStatLine(e) || en === undefined || en === null) return null;
  const old = splitStat(enOf(id), e.jp);
  if (!old) return null;
  const now = splitStat(en, e.jp);
  if (!now || now[1] !== old[1]) return `Only the model name can change on a stat line (the part before ${e.jp.includes('«g:24»') ? '«g:24»' : '":"'}). The stats are locked.`;
  return null;
}
// the other lines a save changes: a part name's clones, every stat line of the same model, or the lines the game
// stores twice (the master and its linked copies, links.py in the Studio) ([id, after] pairs)
function linkedLines(id, after) { return [...partsLines(id, after), ...copyLines(id, after)]; }
const SHARED = ['en', 'mtl', 'edited', 'done'];
function copyLines(id, after) {
  const links = O.layout.links || {}, master = links[id] || id;
  const before = entryOf(id);
  if (SHARED.every(f => JSON.stringify(before[f]) === JSON.stringify(after[f]))) return [];
  const out = [];
  for (const id2 of [master, ...Object.keys(links).filter(f => links[f] === master)]) {
    if (id2 === id || !O.byId[id2]) continue;
    const cur = entryOf(id2), next = {...cur};
    for (const f of SHARED) { if (after[f] === undefined) delete next[f]; else next[f] = after[f]; }
    if (JSON.stringify(next) !== JSON.stringify(cur)) out.push([id2, next]);
  }
  return out;
}
function partsLines(id, after) {
  const k = O.parts?.groupOf[id];
  if (!k || (entryOf(id).en || '') === (after.en || '')) return [];
  const out = [], mine = splitStat(after.en, jpOf(id));
  for (const id2 of O.parts.members[k]) {
    if (id2 === id) continue;
    const cur = entryOf(id2);
    let en;
    if (k.startsWith('n:') || jpOf(id2) === jpOf(id)) en = after.en ?? '';
    else { const theirs = splitStat(enOf(id2), jpOf(id2)); if (!mine || !theirs) continue; en = mine[0] + theirs[1]; }
    if (en === (cur.en || '')) continue;
    out.push([id2, projectSet(cur, {en})]);
  }
  return out;
}
// field updates for [id, after] pairs, by file
function updatesByFile(list, who) {
  const perFile = {};
  for (const [id, after] of list) entryUpdates(id, after, perFile[O.byId[id].file] ||= [], who);
  return Object.entries(perFile).filter(([, args]) => args.length);
}

function partsBadge(e) {
  if (!O.parts || e.group !== 'parts') return '';
  const k = O.parts.groupOf[e.id];
  if (!k) return '';
  const n = O.parts.members[k].length, clone = O.parts.cloneOf[e.id];
  if (clone) return `<span class="badge clone" title="Copies line #${S.byId[clone]?.index} of ${esc(S.byId[clone]?.file.replace('MsgLabels_', '') || '')}">clone</span>`;
  return n > 1 ? `<span class="badge clone-count" title="${isStatLine(e) ? 'Stat lines that share this model name' : 'Lines with the same Japanese that copy this one'}">+${n - 1} clone${n > 2 ? 's' : ''}</span>` : '';
}
function partsInfo(id) {
  const e = S.byId[id];
  if (!O.parts || !e || !O.parts.groupOf[id]) return '';
  const ids = O.parts.members[O.parts.groupOf[id]];
  const where = [...new Set(ids.map(i => PART_WORDS[partType(S.byId[i])] || partType(S.byId[i])))].join(', ');
  if (isStatLine(e)) return `<div class="sub parts-sub">Stat line: only the model name can change; the stats are locked.${ids.length > 1 ? ` Its model name is shared by ${ids.length} stat lines (${esc(where)}) and changes on all of them.` : ''}</div>`;
  return ids.length > 1 ? `<div class="sub parts-sub">Part name: saving it copies the English to all ${ids.length} lines with this Japanese (${esc(where)}).</div>` : '';
}

function clonesFilter() {
  const hide = $('#hide-unused')?.closest('label');
  if (!hide || $('#show-clones')) return;
  hide.insertAdjacentHTML('afterend', '<label class="check" id="show-clones-box" title="Clones copy their primary line: part names with the same Japanese, and stat lines of the same model"><input id="show-clones" type="checkbox"> Show clones</label>');
  try { $('#show-clones').checked = localStorage.getItem('showClones') === 'yes'; } catch (err) {}
  $('#show-clones').onchange = () => { try { localStorage.setItem('showClones', $('#show-clones').checked ? 'yes' : 'no'); } catch (err) {} applyFilter(); };
  const studioApply = window.applyFilter;
  window.applyFilter = function () {
    $('#show-clones-box').hidden = S.group !== 'parts';
    if ($('#show-clones').checked || !O.parts) return studioApply();
    const render = window.renderRows;
    window.renderRows = () => {};
    try { studioApply(); } finally { window.renderRows = render; }
    S.filtered = S.filtered.filter(e => !O.parts.cloneOf[e.id]);
    S.page = Math.min(S.page, Math.max(1, Math.ceil(S.filtered.length / PAGE)) - 1);
    renderRows();
  };
  applyFilter();
}

// ---------- Name check: part names next to the model names on their stat lines ----------
const ROMAN = {'Ⅰ': 'I', 'Ⅱ': 'II', 'Ⅲ': 'III', 'Ⅳ': 'IV', 'Ⅴ': 'V', 'Ⅵ': 'VI', 'Ⅶ': 'VII', 'Ⅷ': 'VIII', 'Ⅸ': 'IX', 'Ⅹ': 'X', '˥': '1', 'З': '3'};
const normName = s => (s || '').replace(/«[^»]*»/g, ' ').replace(/[ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩ˥З]/g, c => ' ' + ROMAN[c]).toUpperCase().replace(/[^A-Z0-9+]/g, '');
function nameSim(a, b) {
  a = normName(a); b = normName(b);
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.includes(b) || b.includes(a)) return 0.8 + 0.15 * Math.min(a.length, b.length) / Math.max(a.length, b.length);
  const d = Array.from({length: b.length + 1}, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0]; d[0] = i;
    for (let j = 1; j <= b.length; j++) { const t = d[j]; d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = t; }
  }
  return 1 - d[b.length] / Math.max(a.length, b.length);
}
const partName = id => (enOf(id) ?? '').replace(/«[^»]*».*/s, '').trim();
const statName = id => (splitStat(enOf(id), jpOf(id)) || [''])[0].trim();
// "+1" upgrades: most stat pages put it after the part type ("Arm+1: Arm/Melee"), so the model name has none
const noPlus = s => s.replace(/\s*\+\s*[0-9˥З]+$/, '');
const sameName = (a, b) => a.replace(/\s+/g, ' ').toLowerCase() === b.replace(/\s+/g, ' ').toLowerCase();
const titleCase = s => s.replace(/\b[A-Z]{3,}\b/g, w => w[0] + w.slice(1).toLowerCase());

// Model/Stats Names: every part name (menus) and every stat page model name, side by side where they belong together.
// Part-name groups with the same English are one unit. Units pair with stat models of the same part type, best English
// match first, and every stat page goes to one unit only. "+1", "+2"... part names sit under their base part name (paired
// with the base's stat page, or its own "+N" page if it has one); "+N" stat pages nobody pairs with sit under their base
// stat page. Stat pages with no part name get rows of their own.
const PART_ORDER = ['arm', 'body', 'leg', 'shoulder', 'grip', 'bp', 'cp', 'ig', 'ip', 'item', 'd'];
const plusOf = s => s.slice(noPlus(s).length);
function nameCheckRows() {
  const P = O.parts, stats = {};
  for (const [k, ids] of Object.entries(P.members)) if (k.startsWith('s:')) for (const t of new Set(ids.map(i => partType(S.byId[i])))) (stats[t] ||= []).push(k);
  // a stat model whose name is exactly some part's name belongs to that part only: "Zenith" is ZENITH's stat page, so
  // ZENITH GLEN CUSTOM (which has no stat page of its own) is not paired with it
  const flat = s => noPlus(s).replace(/\s+/g, ' ').toLowerCase(), partNames = new Set();
  const units = {};
  for (const [k, ids] of Object.entries(P.members)) {
    if (!k.startsWith('n:')) continue;
    const name = partName(ids[0]);
    if (!name) continue;
    partNames.add(flat(name));
    if (isHidden(S.byId[ids[0]])) continue;
    const u = units[name.toLowerCase()] ||= {k, keys: [], ids: [], name, variants: [], sk: null, stat: null, score: 0};
    u.keys.push(k); u.ids.push(...ids);
  }
  const list = Object.values(units);
  const baseOf = u => noPlus(u.name) !== u.name ? units[noPlus(u.name).toLowerCase()] : null;
  const typesOf = ids => new Set(ids.map(i => partType(S.byId[i])));
  const cands = [];
  for (const u of list) {
    if (baseOf(u)) continue;
    for (const t of typesOf(u.ids)) for (const sk of stats[t] || []) {
      const sn = statName(P.members[sk][0]);
      if (partNames.has(flat(sn)) && flat(sn) !== flat(u.name)) continue;
      const sc = nameSim(noPlus(u.name), noPlus(sn));
      if (sc >= 0.5) cands.push([sc, u, sk]);
    }
  }
  // links the team set: "confirmed" pairs first, "removed" pairs never
  const links = O.nameLinks || {};
  const used = new Set();
  for (const u of list) {
    const l = links[u.k];
    if (l?.state === 'confirmed' && P.members[l.sk] && !used.has(l.sk)) { u.sk = l.sk; u.score = 1; u.confirmed = true; used.add(l.sk); }
  }
  cands.sort((a, b) => b[0] - a[0]);
  for (const [sc, u, sk] of cands) {
    if (u.sk || used.has(sk) || (links[u.k]?.state === 'removed' && links[u.k].sk === sk)) continue;
    u.sk = sk; u.score = sc; used.add(sk);
  }
  for (const u of list) {
    const b = baseOf(u);
    if (!b) continue;
    b.variants.push(u); u.base = b;
    if (!b.sk) continue;
    const want = (noPlus(statName(P.members[b.sk][0])) + plusOf(u.name)).toLowerCase();
    let own = null;
    for (const t of typesOf(u.ids)) for (const sk of stats[t] || []) if (!used.has(sk) && statName(P.members[sk][0]).toLowerCase() === want) own = sk;
    if (own) used.add(own);
    u.sk = own || b.sk; u.score = b.score;
  }
  for (const u of list) if (u.sk) u.stat = statName(P.members[u.sk][0]);
  const rows = [];
  for (const u of list) {
    if (u.base) continue;
    const statVariants = [...new Set(u.variants.map(v => v.sk).filter(sk => sk && sk !== u.sk))];
    rows.push({...u, statVariants, first: u.ids[0]});
  }
  // stat pages no part name pairs with: one row per base model, its "+N" pages under it
  const orphans = {};
  for (const [sk, ids] of Object.entries(P.members)) {
    if (!sk.startsWith('s:') || used.has(sk)) continue;
    const sn = statName(ids[0]);
    (orphans[noPlus(sn).toLowerCase() + '|' + [...typesOf(ids)].sort()] ||= []).push([sk, sn]);
  }
  for (const group of Object.values(orphans)) {
    group.sort(([, a], [, b]) => (noPlus(a) === a ? 0 : 1) - (noPlus(b) === b ? 0 : 1) || a.localeCompare(b));
    const [[sk, sn], ...rest] = group;
    rows.push({k: sk, keys: [], ids: [], name: null, variants: [], sk, stat: sn, score: 1, statVariants: rest.map(([k]) => k), first: P.members[sk][0]});
  }
  for (const r of rows) {
    r.same = !!(r.name && r.stat) && sameName(noPlus(r.name), noPlus(r.stat)) && r.variants.every(v => v.stat && sameName(noPlus(v.name), noPlus(v.stat)));
    // which list it goes in: 0 linked (same name, confirmed or a strong match), 1 questionable link, 2 menu name only, 3 stat page only
    r.status = !r.name ? 'stat' : !r.sk ? 'menu' : r.same ? 'same' : r.confirmed ? 'confirmed' : r.score >= 0.7 ? 'strong' : 'weak';
    r.section = {same: 0, confirmed: 0, strong: 0, weak: 1, menu: 2, stat: 3}[r.status];
    const e = S.byId[r.first];
    r.order = [PART_ORDER.indexOf(partType(e)), e.index];
  }
  return rows.sort((a, b) => a.section - b.section || a.order[0] - b.order[0] || a.order[1] - b.order[1]);
}

// the usual number of lines per part name: 2 arms + body + legs for a Wanzer, a pair of hand or shoulder weapons, one otherwise
function unusualClones() {
  const out = [];
  for (const [k, ids] of Object.entries(O.parts.members)) {
    if (!k.startsWith('n:') || isHidden(S.byId[ids[0]])) continue;
    const c = {};
    for (const id of ids) { const t = partType(S.byId[id]); c[t] = (c[t] || 0) + 1; }
    const types = Object.keys(c).sort().join();
    const ok = types === 'arm,body,leg' ? c.arm === 2 && c.body === 1 && c.leg === 1
      : types === 'grip' || types === 'shoulder' ? ids.length === 2 : ids.length === 1;
    if (!ok) out.push({k, ids, name: partName(ids[0]), has: Object.entries(c).map(([t, n]) => `${n} ${PART_WORDS[t] || t}`).join(', ')});
  }
  return out.sort((a, b) => a.has.localeCompare(b.has) || a.name.localeCompare(b.name));
}

function namesTab() {
  if (!O.isAdmin) return;
  const studioRenderTabs = window.renderTabs;
  window.renderTabs = function () {
    studioRenderTabs();
    const b = document.createElement('button');
    b.id = 'names-tab'; b.className = O.namesOpen ? 'active' : '';
    if (O.namesOpen) $('#tabs').querySelectorAll('button').forEach(x => x.classList.remove('active'));
    b.innerHTML = `Model/Stats Names<small id="names-tab-count">${namesCount()}</small>`;
    b.onclick = () => { O.namesOpen = true; renderTabs(); renderNameCheck(); };
    $('#tabs').appendChild(b);
    if (O.namesOpen) b.classList.add('active');
  };
  $('#tabs').addEventListener('click', ev => {
    const b = ev.target.closest('button');
    if (b && b.id !== 'names-tab' && O.namesOpen) { O.namesOpen = false; $('#names-page').hidden = true; if (b.id !== 'claims-tab') $('#app').hidden = false; }
    if (b && b.id === 'names-tab' && O.claimsOpen) { O.claimsOpen = false; $('#claims-page').hidden = true; }
  }, true);
  $('main').insertAdjacentHTML('beforeend', '<section id="names-page" class="claims-page" hidden></section>');
  fb.onSnapshot(ref('meta', 'partsNames'), snap => { O.nameDecisions = (snap.exists() && snap.data().decided) || {}; O.nameLinks = (snap.exists() && snap.data().links) || {}; if (O.namesOpen) renderNameCheck(); });
  if (S.config) renderTabs();
}

// Undo a decision: a saved one puts the part name and the stat page model name back as they were (from the decision,
// or for decisions made before that was recorded, from the last upload from the Studio), then the row is undecided
function undoLines(k, d) {
  const list = [];
  if (d.choice === 'saved' && O.parts.members[k]) {
    const id = O.parts.members[k][0], e = O.byId[id].e;
    const part = !k.startsWith('n:') ? (entryOf(id).en || '') : d.prevPart !== undefined ? (d.prevPart === e.jp && e.english ? '' : d.prevPart) : seedOf(id);
    if ((entryOf(id).en || '') !== part) {
      const after = {...entryOf(id)};
      if (part) after.en = part; else delete after.en;
      list.push([id, after], ...linkedLines(id, after));
    }
    const sid = (O.parts.members[d.stat] || [])[0];
    if (sid) {
      const cur = splitStat(enOf(sid), jpOf(sid));
      const name = d.prevStat !== undefined ? d.prevStat : (splitStat(seedOf(sid), jpOf(sid)) || [])[0];
      if (cur && name !== undefined && cur[0].trim() !== name.trim()) {
        const after = {...entryOf(sid), en: name.trim() + cur[1]};
        list.push([sid, after], ...linkedLines(sid, after));
      }
    }
  }
  return list;
}
// write [id, after] pairs together: 200 entries per commit (a commit takes 500 server timestamps), all commits at once
async function writeLines(list, extra) {
  const byId = new Map(list);
  const files = {};
  for (const [id, after] of byId) (files[O.byId[id].file] ||= []).push([id, after]);
  const chunks = [];
  for (const [file, pairs] of Object.entries(files)) for (let i = 0; i < pairs.length; i += 200) chunks.push(pairs.slice(i, i + 200));
  const batches = [];
  let batch = fb.writeBatch(db), n = 0;
  for (const chunk of chunks) {
    if (n + chunk.length > 200 && n) { batches.push(batch); batch = fb.writeBatch(db); n = 0; }
    for (const [file, args] of updatesByFile(chunk)) batch.update(ref('files', file), ...args);
    n += chunk.length;
  }
  if (extra) extra(batch);
  batches.push(batch);
  await Promise.all(batches.map(b => b.commit()));
}
async function undoDecision(k, d) {
  await writeLines(undoLines(k, d), b => b.update(ref('meta', 'partsNames'), new fb.FieldPath('decided', k), fb.deleteField()));
}

async function setNames(ids, sk, newPart, newStat) {
  const list = [];
  if (newPart !== null && !sameAs(partName(ids[0]), newPart)) {
    const id = ids[0], after = projectSet(entryOf(id), {en: newPart});
    list.push([id, after], ...linkedLines(id, after));
  }
  if (newStat !== null && sk) {
    const id = O.parts.members[sk][0], cur = splitStat(enOf(id), jpOf(id));
    if (!cur) throw new Error('That stat line has no English to change yet.');
    if (cur[0].trim() !== newStat) { const after = projectSet(entryOf(id), {en: newStat + cur[1]}); list.push([id, after], ...linkedLines(id, after)); }
  }
  for (const [id, after] of list.slice(0, 1)) { const errors = check(id, after.en || '', speakerMap()).errors; if (errors.length && !confirm(`${errors.join('\n')}\n\nSave anyway?`)) throw new Error('Not saved.'); }
  for (const [file, args] of updatesByFile(list)) await fb.updateDoc(ref('files', file), ...args);
  return list.length;
}
const sameAs = (a, b) => (a || '') === (b || '');

// the tab's "decided/all" count, like the other tabs' "translated/all": rows whose columns are all saved
function namesCount(rows) {
  if (!O.parts) return '';
  rows ||= nameCheckRows();
  const dec = O.nameDecisions || {};
  const done = rows.filter(r => (r.name === null || r.keys.every(k => dec[k])) && (r.sk === null || dec[r.sk])).length;
  return `${fmt(done)}/${fmt(rows.length)}`;
}

function renderNameCheck() {
  $('#app').hidden = true;
  const page = $('#names-page'); page.hidden = false;
  if (!O.parts) { page.innerHTML = '<p>Loading…</p>'; return; }
  const dec = O.nameDecisions || {}, rows = nameCheckRows(), odd = unusualClones();
  const partDone = r => r.name === null || r.keys.every(k => dec[k]), statDone = r => r.sk === null || !!dec[r.sk];
  const open = rows.filter(r => !(partDone(r) && statDone(r))), done = Object.entries(dec).sort(([, a], [, b]) => (b.t?.toMillis?.() || 0) - (a.t?.toMillis?.() || 0));
  const toCheck = open.filter(r => !r.same).length;
  const cnt = $('#names-tab-count'); if (cnt) cnt.textContent = namesCount(rows);
  const where = ids => [...new Set(ids.map(i => PART_WORDS[partType(S.byId[i])] || partType(S.byId[i])))].join(', ');
  const kept = O.nameKeep ||= {};
  const lines = n => `${fmt(n)} entr${n === 1 ? 'y' : 'ies'}`;
  // "8 entries: arm ×2, arm+1 ×2, body, body+1, legs, legs+1": each entry's part type and its +N, read from its Japanese
  const kinds = ids => {
    const c = {};
    for (const i of ids) {
      const m = /\+\s*([0-9˥З]+)/.exec(S.byId[i].jp.split('\n')[0]);
      const label = (PART_WORDS[partType(S.byId[i])] || partType(S.byId[i])) + (m ? '+' + m[1].replace(/˥/g, '1').replace(/З/g, '3') : '');
      c[label] = (c[label] || 0) + 1;
    }
    return Object.entries(c).map(([k, n]) => n > 1 ? `${k} ×${n}` : k).join(', ');
  };
  const statInfo = r => { const ids = [r.sk, ...r.statVariants].flatMap(sk => O.parts.members[sk]); return `${lines(ids.length)}: ${esc(kinds(ids))}`; };
  const partCell = r => r.name === null ? '<td class="muted nc-none">No menu name</td>'
    : `<td><input class="nc-part" value="${esc(kept[r.k]?.[0] ?? r.name)}"><div class="muted">${lines(r.ids.length)}: ${esc(kinds(r.ids))}${r.variants.map(v => `<br>+ ${esc(v.name)}: ${lines(v.ids.length)}, ${esc(kinds(v.ids))}`).join('')}</div>
      ${partDone(r) ? '<span class="badge done">saved</span>' : '<button class="small" data-save-part>Save menu name</button>'}</td>`;
  const statCell = r => r.sk === null ? '<td class="muted nc-none">No stat page found</td>'
    : `<td><input class="nc-stat" value="${esc(kept[r.k]?.[1] ?? r.stat)}"><div class="muted">${statInfo(r)}${r.statVariants.length ? ` (including ${r.statVariants.map(sk => esc(statName(O.parts.members[sk][0]))).join(', ')})` : ''}</div>
      ${statDone(r) ? '<span class="badge done">saved</span>' : '<button class="small" data-save-stat>Save stat name</button>'}</td>`;
  const STATUS = {same: ['nc-same', 'Same name', 'The menu and stat page names already match (ignoring capitals and +N)'],
    confirmed: ['nc-confirmed', 'Confirmed link', 'You confirmed these belong together'],
    strong: ['nc-strong', 'Linked', 'Close English names, so they are taken to be the same part'],
    weak: ['nc-weak', 'Questionable link', 'Only a loose English match: check it is the same part'],
    menu: ['nc-none-badge', 'No stat page', 'No stat page name was found for this menu name'],
    stat: ['nc-none-badge', 'No menu name', 'No menu name was found for this stat page']};
  const statusCell = r => {
    const [cls, label, tip] = STATUS[r.status];
    const linkButtons = r.name !== null && r.sk !== null
      ? `${r.status === 'confirmed' || r.status === 'same' ? '' : `<button class="small" data-confirm title="Mark this link as right">Confirm link</button>`}
         <button class="small" data-unlink title="These are not the same part: show them as separate rows">Remove link</button>` : '';
    return `<td class="nc-status"><span class="nc-badge ${cls}" title="${esc(tip)}">${label}</span>
      ${r.name !== null && r.sk !== null && !partDone(r) && !statDone(r) ? '<button class="small primary" data-save-both>Save both</button>' : ''}${linkButtons}</td>`;
  };
  const SECTIONS = ['Linked names: menu and stat page names that belong together', 'Questionable links: check these are the same part',
    'Menu names with no stat page', 'Stat pages with no menu name'];
  let body = '', section = -1;
  open.forEach((r, i) => {
    if (r.section !== section) {
      section = r.section;
      body += `<tr class="nc-section"><th colspan="3">${SECTIONS[section]} (${fmt(open.filter(x => x.section === section).length)})</th></tr>`;
    }
    body += `<tr data-row="${i}">${partCell(r)}${statCell(r)}${statusCell(r)}</tr>`;
  });
  page.innerHTML = `<h2>Model/Stats Names</h2>
    <p>Every menu page name next to the stat page name it belongs to. Its +1, +2… upgrades are listed with it and change with it.
      Edit a box and save that column (or <b>Save both</b>). Saving a menu name changes it on every clone and on its +1, +2… names; saving a stat
      page name changes it on every stat entry of that model, which already covers the +1, +2… parts (they say "arm+1" and so on), plus any
      +1, +2… stat pages listed with it. The right column says how sure the link is: <span class="nc-badge nc-same">Same name</span>
      <span class="nc-badge nc-confirmed">Confirmed link</span> <span class="nc-badge nc-strong">Linked</span> <span class="nc-badge nc-weak">Questionable link</span>.
      <b>Confirm link</b> keeps a pair together; <b>Remove link</b> splits it into a menu-only and a stat-only row. A row moves to <b>Decided</b> once
      both its columns are saved. "Entries" are single lines in the Parts &amp; items list.</p>
    <div class="claim-box"><h3>To decide (${fmt(open.length)}, ${fmt(toCheck)} not matching)</h3>
      ${open.length ? `<table class="claim-table name-check"><colgroup><col class="nc-col"><col class="nc-col"><col></colgroup>
        <thead><tr><th>Menu page name</th><th>Stat page name</th><th></th></tr></thead><tbody>${body}</tbody></table>` : '<p class="muted">Nothing left to decide.</p>'}
    </div>
    <div class="claim-box"><details data-nc="done"${O.ncOpen?.done ? ' open' : ''}><summary>Decided (${fmt(done.length)})</summary>
      ${done.length ? `<p><button class="small" id="nc-undo-all">Undo all ${fmt(done.length)}</button> <span class="muted">Saved ones get their old names back.</span></p>` : ''}
      <table class="claim-table"><thead><tr><th>Menu page name</th><th>Stat page name</th><th>Decision</th><th></th></tr></thead><tbody>
      ${done.map(([k, d]) => `<tr><td>${k.startsWith('n:') ? esc(d.part ?? '') : ''}</td><td>${k.startsWith('s:') || d.prevStat !== undefined ? esc(d.statName ?? '') : ''}</td><td>${d.choice === 'kept' ? 'Kept' : 'Saved'} by ${esc(nm(d))}</td>
        <td><button class="small" data-undo="${esc(k)}" title="Put it back in the list to decide; a saved one gets its old names back">Undo</button></td></tr>`).join('')}</tbody></table></details>
    <details data-nc="odd"${O.ncOpen?.odd ? ' open' : ''}><summary>Unusual clone counts (${fmt(odd.length)})</summary>
      <p class="muted">Usual: a Wanzer part name has 2 arms, a body and legs; hand and shoulder weapons come in pairs; everything else once.</p>
      <table class="claim-table"><thead><tr><th>Part name</th><th>Entries</th></tr></thead><tbody>${odd.map(r => `<tr><td>${esc(r.name)}</td><td>${esc(r.has)}</td></tr>`).join('')}</tbody></table></details></div>`;
  for (const d of page.querySelectorAll('details[data-nc]')) d.ontoggle = () => { (O.ncOpen ||= {})[d.dataset.nc] = d.open; };
  for (const tr of page.querySelectorAll('tr[data-row]')) {
    const r = open[+tr.dataset.row], part = tr.querySelector('.nc-part'), stat = tr.querySelector('.nc-stat');
    const remember = () => { kept[r.k] = [part?.value, stat?.value]; };
    if (part) part.oninput = remember;
    if (stat) stat.oninput = remember;
    const link = state => fb.setDoc(ref('meta', 'partsNames'), {links: {[r.k]: {sk: r.sk, state, e: O.email, n: O.name, t: now()}}}, {merge: true})
      .then(() => flash(state === 'confirmed' ? 'Link confirmed' : 'Link removed')).catch(e => alert(e.message));
    tr.querySelector('[data-confirm]')?.addEventListener('click', () => link('confirmed'));
    tr.querySelector('[data-unlink]')?.addEventListener('click', () => link('removed'));
    const save = async (doPart, doStat) => {
      for (const b of tr.querySelectorAll('button')) b.disabled = true;
      try {
        const p = part ? capsName(part.value.trim()) : null, st = stat ? stat.value.trim() : null, decided = {};
        const base = {choice: 'saved', part: p ?? '', statName: st ?? '', e: O.email, n: O.name, t: now()};
        // part names: the row's and its "+N" upgrades', each keeping its own +N
        if (doPart && p !== null) for (const v of [r, ...r.variants]) for (const key of v.keys) {
          await setNames(O.parts.members[key], null, p + plusOf(v.name), null);
          decided[key] = {...base, part: p + plusOf(v.name), prevPart: v.name, stat: null};
        }
        // stat pages: the row's and its "+N" ones, each keeping its own +N
        if (doStat && st !== null) for (const sk of [r.sk, ...r.statVariants]) {
          const old = statName(O.parts.members[sk][0]);
          await setNames([], sk, null, st + plusOf(old));
          decided[sk] = {...base, statName: st + plusOf(old), prevStat: old, stat: sk};
        }
        await fb.setDoc(ref('meta', 'partsNames'), {decided}, {merge: true});
        delete kept[r.k];
        flash('Saved');
      } catch (e) { alert(e.message); for (const b of tr.querySelectorAll('button')) b.disabled = false; }
    };
    tr.querySelector('[data-save-part]')?.addEventListener('click', () => save(true, false));
    tr.querySelector('[data-save-stat]')?.addEventListener('click', () => save(false, true));
    tr.querySelector('[data-save-both]')?.addEventListener('click', () => save(true, true));
  }
  for (const b of page.querySelectorAll('[data-undo]')) b.onclick = () => { b.disabled = true; undoDecision(b.dataset.undo, dec[b.dataset.undo]).then(() => flash('Undone')).catch(e => { alert(e.message); b.disabled = false; }); };
  const all = $('#nc-undo-all');
  if (all) all.onclick = async () => {
    if (!confirm(`Undo all ${done.length} decisions? Names you saved go back to what they were.`)) return;
    all.disabled = true;
    all.textContent = `Undoing ${done.length}…`;
    try { await writeLines(done.flatMap(([k, d]) => undoLines(k, d)), b => b.set(ref('meta', 'partsNames'), {decided: {}})); flash('All undone'); }
    catch (e) { alert(e.message); all.disabled = false; }
  };
}

// testing only: the emulator page exposes its state to test scripts
if (emulator) window.__online = {O, nameCheckRows, unusualClones};

// ---------- claims: "I'm translating these" for a week, from the Claims tab ----------
// claims/{auto}: {uid, n, e, t, group, from, to}. Story claims are mission numbers; every other tab's are its
// line numbers (each line's place in that tab, shown as "line N" on its row). A claim older than a week is gone.
// A reviewer or admin can mark a claim finished (done: {e, n, t}): it never runs out, nobody can claim those
// numbers again, and its owner can't renew or release it. Reopen (reviewers and admins) deletes it.

const WEEK = 7 * 24 * 3600 * 1000;
const claimTime = c => c?.t?.toMillis ? c.t.toMillis() : Date.now();
const live = c => !!c.done || claimTime(c) + WEEK > Date.now();
const until = c => new Date(claimTime(c) + WEEK).toLocaleDateString([], {month: 'short', day: 'numeric'});
const unit = group => group === 'story' ? 'Mission' : 'Line';
const doneTime = c => c?.done?.t?.toMillis ? c.done.t.toMillis() : Date.now();
const doneDate = c => new Date(doneTime(c)).toLocaleDateString([], {month: 'short', day: 'numeric'});
const rangeText = c => c.from === c.to ? `${c.from}` : `${c.from}-${c.to}`;

// line numbers of the non-story tabs: each line's place among its tab's lines, in the Studio's order
function numberLines() {
  O.lineNo = {}; O.groupSize = {};
  for (const e of S.entries) if (e.group !== 'story') O.lineNo[e.id] = O.groupSize[e.group] = (O.groupSize[e.group] || 0) + 1;
  O.missions = [...new Set(S.entries.filter(e => e.group === 'story').map(e => +e.mission))].sort((a, b) => a - b);
}
// A story mission's English name: the game's mission name list (MsgLabels_mission_name line N is mission N,
// "M-41«g:24»Mopping Up") as the script has it now; [in-game label, name]
// The English mission titles as the team's title pictures show them (workspace/images/mtittle_bg_NN.png, NN = the
// mission number here; there is no picture 48). These win over the text list below, which has older wording.
const TITLE_PICTURES = {1: "Combat Exercise I", 2: "Combat Exercise II", 3: "Combat Exercise III", 4: "Assault Scouts", 5: "Vehicle Pursuit", 6: "Sniper operation", 7: "Disruption of Supply Lines", 8: "Arms Factory Defense", 9: "The Hunt", 10: "Suspicion", 11: "Urban assault operation", 12: "Mail river bridge skirmish", 13: "Fierce battle in the valley", 14: "Tank hunting", 15: "Supplies destruction", 16: "New model", 17: "Spy's arrest", 18: "Crash site investigation", 19: "Trespassing", 20: "Desert ambush operation", 21: "Mercenary base defense", 22: "Repair operation", 23: "New weapon Test 1", 24: "New weapon Test 2", 25: "Through the dust", 26: "Arena guards", 27: "Arena bomb threat", 28: "Champ", 29: "Swarm of Mobile Weapons", 30: "Journalists", 31: "Media relations", 32: "Escorts", 33: "Resumption", 34: "Codename", 35: "Oddeye", 36: "Wipeout operation", 37: "Comrades", 38: "Anti-vampire unit", 39: "Anti-V experimental weapons test", 40: "Airforce Base Assault", 41: "Fortress", 42: "Hell's bridge", 43: "Vampire", 44: "Mage Corps", 45: "Rescue", 46: "Complications", 47: "Memories", 49: "Remnants elimination", 50: "Aisha", 51: "Midnight rescue operation", 52: "Investigation", 53: "Gathering information", 54: "B-Organization Assault", 55: "Devil's seed", 56: "Retreating forces", 57: "The tragedy of Larcus Incident", 58: "Experimental unit", 59: "The Second Huffman War begins", 60: "And then... This..."};
function missionName(m) {
  const id = `MsgLabels_mission_name_msg_${String(m).padStart(3, '0')}`;
  const text = (S.project[id] || {}).en || S.byId[id]?.jp || '';
  const [label, name] = text.includes('»') ? [text.split('«')[0], text.split('»').slice(1).join('»')] : ['', text];
  return [label, TITLE_PICTURES[m] || name.replace(/«[^»]*»/g, '').trim()];
}
const numberOf = e => e.group === 'story' ? +e.mission : O.lineNo[e.id];
function claimOf(e) {
  const n = numberOf(e);
  return Object.values(O.claims).find(c => c.group === e.group && live(c) && n >= c.from && n <= c.to) || null;
}

// Someone else's claim locks a line: only they and admins change it (the claim, or null when you may)
function lockedBy(id) {
  const c = O.lineNo && S.byId[id] ? claimOf(S.byId[id]) : null;
  return c && !c.done && c.uid !== O.user.uid && !O.isAdmin ? c : null;
}
// ---------- "Reviewed" box on every line (online only) ----------
// A tick lives in its file's document: files/{file}.reviewed.{id} = {e, t} (who, shown as their username, and when).
// Reviewers and admins tick it; editors see it greyed out. Opening a line or changing it ticks it for reviewers and
// admins. It is not part of the script .md export. meta/reviewed only remembers which one-time steps have run.

const reviewedOf = id => { const f = O.byId[id]?.file; return f ? (O.files[f]?.reviewed || {})[id] : undefined; };
const isReviewed = id => !!reviewedOf(id);
const mark = () => ({e: O.email, t: now()});
// the lines the Studio lists by default (not hidden, not empty), in every tab: what the review meter counts
const listedLines = () => S.entries.filter(e => !isHidden(e) && (e.jp.trim() || (S.project[e.id] || {}).en !== undefined));

// "Review progress" meter, on the MTL bar's line at its right end
$('.mtlbar').appendChild($('#saved'));
$('.basebar').hidden = true;
$('.mtlbar').insertAdjacentHTML('beforeend', `<span class="reviewbar" title="Lines with the Reviewed box ticked, out of all the lines in game (every tab)">
  <span class="meter"><span id="review-fill"></span></span><span id="review-text">Review progress</span></span>`);
function reviewMeter() {
  if (typeof S === 'undefined' || !S.entries.length) return;
  const all = listedLines(), done = all.filter(e => isReviewed(e.id)).length, pct = all.length ? 100 * done / all.length : 0;
  $('#review-text').textContent = `Review progress ${pct.toFixed(1)}% · ${fmt(done)} of ${fmt(all.length)} lines reviewed`;
  $('#review-fill').style.width = pct + '%';
}

const reviewedBadge = e => isReviewed(e.id) ? '<span class="badge reviewed" title="Marked reviewed">reviewed</span> ' : '';

// ticks changed in a file document (someone else, or yourself): redraw those rows, the meter and the box
function liveReviewed(ids) {
  if (!ids.size) return;
  for (const id of ids) refreshRow(id);
  reviewMeter();
  if (S.current && ids.has(S.current)) reviewedBox(S.current);
}

// a linked line (master and its copies, see copyLines) is ticked or unticked as one
function linkGroup(id) {
  const links = O.layout.links || {}, master = links[id] || id;
  return [master, ...Object.keys(links).filter(f => links[f] === master)].filter(i => O.byId[i]);
}
function setReviewed(id, on) {
  const ids = linkGroup(id), v = on ? mark() : fb.deleteField();
  if (ids.length < 2) return fb.updateDoc(ref('files', O.byId[id].file), new fb.FieldPath('reviewed', id), v);
  const perFile = {};
  for (const i of ids) (perFile[O.byId[i].file] ||= []).push(new fb.FieldPath('reviewed', i), v);
  const batch = fb.writeBatch(db);
  for (const [file, args] of Object.entries(perFile)) batch.update(ref('files', file), ...args);
  return batch.commit();
}

function autoReview(id) {
  if (!O.canReview || !O.byId[id] || isReviewed(id)) return;
  setReviewed(id, true).then(() => history(id, 'reviewed', '', 'Reviewed')).catch(err => console.warn('auto review', err.message));
}

// one-time steps, run by the first admin to open the page: story page 1 (200 lines) and the whole Names tab start out
// reviewed, every line a person has already edited counts as reviewed, and ticks from the first version (all in
// meta/reviewed) move to the files
async function reviewSetup() {
  if (!O.isAdmin) return;
  const flags = await fb.getDoc(ref('meta', 'reviewed'));
  const f = flags.exists() ? flags.data() : {};
  const who = mark(), add = {};
  const tick = (id, v = who) => { if (O.byId[id] && !isReviewed(id)) (add[O.byId[id].file] ||= []).push(new fb.FieldPath('reviewed', id), v); };
  if (!flags.exists()) for (const e of listedLines().filter(e => e.group === 'story').slice(0, PAGE)) tick(e.id);
  for (const [id, v] of Object.entries(f.ids || {})) tick(id, {e: v.e, t: v.t});
  if (!f.editedMarkedAll) for (const e of listedLines()) if ((S.project[e.id] || {}).edited) tick(e.id);
  if (!f.namesMarked) for (const e of listedLines()) if (e.group === 'names') tick(e.id);
  const files = Object.entries(add);
  for (let i = 0; i < files.length; i += 20) {
    const batch = fb.writeBatch(db);
    for (const [file, args] of files.slice(i, i + 20)) batch.update(ref('files', file), ...args);
    await batch.commit();
  }
  if (!files.length && f.inFiles && f.editedMarkedAll && f.namesMarked) return;
  await fb.setDoc(ref('meta', 'reviewed'), {seeded: f.seeded || who, editedMarkedAll: f.editedMarkedAll || who, namesMarked: f.namesMarked || who, inFiles: true}, {merge: true});
}

// one-time step (admin asked 2026-11-25): every Parts & items line (names, and help texts with stats) loses its MTL flag
// and the "Source: Claude's machine translation (MTL)." line of its note
// one-time step (admin asked 2026-11-27): every menu page (part) name in capitals, control codes left as they are
const capsName = s => s.replace(/(«[^»]*»)|([^«]+)/g, (m, code, text) => code || text.toUpperCase());
async function menuNamesCaps() {
  if (!O.isAdmin) return;
  const flags = await fb.getDoc(ref('meta', 'reviewed'));
  if (flags.exists() && flags.data().menuNamesCaps) return;
  const list = [];
  for (const id of Object.keys(O.byId)) {
    if (!id.startsWith('MsgLabels_parts_menu_')) continue;
    const base = enOf(id);
    if (base && capsName(base) !== base) list.push([id, {...entryOf(id), en: capsName(base)}]);
  }
  if (list.length) await writeLines(list);
  await fb.setDoc(ref('meta', 'reviewed'), {menuNamesCaps: mark()}, {merge: true});
}
// one-time step (admin asked 2026-12-16): the lines the game stores twice get one English. The master (earlier
// mission) wins, unless only the copy was edited by a person; the losing English is kept in that line's note.
async function linkCopies() {
  if (!O.isAdmin || !Object.keys(O.layout.links || {}).length) return;
  const flags = await fb.getDoc(ref('meta', 'reviewed'));
  if (flags.exists() && flags.data().linksSynced) return;
  const list = [], keep = (cur, lost) => {
    const note = (cur.note ? cur.note + '\n' : '') + 'English before linking: ' + lost.replace(/\n/g, ' / ');
    return {...cur, note};
  };
  for (const [copy, master] of Object.entries(O.layout.links)) {
    if (!O.byId[copy] || !O.byId[master]) continue;
    const c = entryOf(copy), m = entryOf(master);
    const copyWins = c.en !== undefined && (m.en === undefined || (c.edited && !m.edited));
    const [win, lose, loseId] = copyWins ? [c, m, master] : [m, c, copy];
    const next = {...lose};
    for (const f of SHARED) { if (win[f] === undefined) delete next[f]; else next[f] = win[f]; }
    const after = lose.en !== undefined && lose.en !== win.en ? keep(next, lose.en) : next;
    if (JSON.stringify(after) !== JSON.stringify(lose)) list.push([loseId, after]);
  }
  if (list.length) await writeLines(list);
  await fb.setDoc(ref('meta', 'reviewed'), {linksSynced: mark()}, {merge: true});
}
// one-time step (admin asked 2026-12-17): every linked copy gets its master's tags (reviewed, edited, MTL, done)
async function copyTags() {
  if (!O.isAdmin || !Object.keys(O.layout.links || {}).length) return;
  const flags = await fb.getDoc(ref('meta', 'reviewed'));
  if (flags.exists() && flags.data().copyTags) return;
  const list = [], ticks = {};
  for (const [copy, master] of Object.entries(O.layout.links)) {
    if (!O.byId[copy] || !O.byId[master]) continue;
    const c = entryOf(copy), next = {...c}, m = entryOf(master);
    for (const f of SHARED) { if (m[f] === undefined) delete next[f]; else next[f] = m[f]; }
    if (JSON.stringify(next) !== JSON.stringify(c)) list.push([copy, next]);
    const r = reviewedOf(master), rc = reviewedOf(copy);
    if (!!r !== !!rc) (ticks[O.byId[copy].file] ||= []).push(new fb.FieldPath('reviewed', copy), r ? {e: r.e, t: r.t} : fb.deleteField());
  }
  if (list.length) await writeLines(list);
  const files = Object.entries(ticks);
  for (let i = 0; i < files.length; i += 20) {
    const batch = fb.writeBatch(db);
    for (const [file, args] of files.slice(i, i + 20)) batch.update(ref('files', file), ...args);
    await batch.commit();
  }
  await fb.setDoc(ref('meta', 'reviewed'), {copyTags: mark()}, {merge: true});
}
const MTL_SOURCE = /^Source: Claude's machine translation \(MTL\)\.( Since edited by a person\.)?$/;
async function partsNotMtl() {
  if (!O.isAdmin) return;
  const flags = await fb.getDoc(ref('meta', 'reviewed'));
  if (flags.exists() && flags.data().partsNotMtl) return;
  const perFile = {};
  for (const id of Object.keys(O.byId)) {
    if (!id.startsWith('MsgLabels_parts_')) continue;
    const before = entryOf(id), after = {...before};
    delete after.mtl;
    if (before.note) {
      const note = before.note.split('\n').filter(l => !MTL_SOURCE.test(l)).join('\n').trim();
      if (note) after.note = note; else delete after.note;
    }
    if (JSON.stringify(after) === JSON.stringify(before)) continue;
    (perFile[O.byId[id].file] ||= []).push([id, after]);
  }
  // a commit takes at most 500 server timestamps (one per line here), so save 200 lines at a time
  for (const [file, list] of Object.entries(perFile)) for (let i = 0; i < list.length; i += 200) {
    const args = [];
    for (const [id, after] of list.slice(i, i + 200)) entryUpdates(id, after, args);
    if (args.length) await fb.updateDoc(ref('files', file), ...args);
  }
  await fb.setDoc(ref('meta', 'reviewed'), {partsNotMtl: mark()}, {merge: true});
}

function reviewedBox(id) {
  document.querySelectorAll('#editor .reviewed-check').forEach(el => el.remove());
  if (!O.byId[id] || !$('#done')) return;
  const r = reviewedOf(id);
  const title = r ? `Marked reviewed by ${nm(r)}, ${when(r.t)}` : O.canReview ? 'Tick once this line has been reviewed' : 'Reviewers and admins tick this';
  $('#done').closest('label').insertAdjacentHTML('afterend', `<label class="check reviewed-check" title="${esc(title)}">
    <input id="reviewed" type="checkbox"${r ? ' checked' : ''}${O.canReview ? '' : ' disabled'}> Reviewed</label>`);
  $('#reviewed').onchange = async ev => {
    const on = ev.target.checked;
    try {
      await setReviewed(id, on);
      history(id, 'reviewed', on ? '' : 'Reviewed', on ? 'Reviewed' : '');
    } catch (err) { alert('Could not save: ' + err.message); ev.target.checked = !on; }
  };
}

const LOCKED_FIELDS = ['#en', '#note', '#save', '#clear', '#copy-jp', '#done', '#mtl', '#edited', '#hidden'];
function lockEditor(id) {
  const c = lockedBy(id);
  for (const sel of LOCKED_FIELDS) {
    const el = $(sel);
    if (!el) continue;
    if (c) { if (!el.disabled) { el.disabled = true; el.dataset.claimLocked = '1'; } }
    else if (el.dataset.claimLocked) { el.disabled = false; delete el.dataset.claimLocked; }
  }
}

function listenClaims() {
  fb.onSnapshot(fb.collection(db, 'claims'), snap => {
    O.claims = Object.fromEntries(snap.docs.map(d => [d.id, d.data()]));
    if (!O.wrapped) return;
    renderRows();
    onlineEditorInfo();
    renderClaimCount();
    if (O.claimsOpen) renderClaims();
  });
}

function claimBadge(e) {
  if (!O.lineNo) return '';
  const c = claimOf(e);
  const no = e.group === 'story' ? '' : `<span class="badge" title="This line's number for claims">line ${fmt(O.lineNo[e.id])}</span> `;
  if (!c) return no;
  if (c.done) return `${no}<span class="badge claim done" title="Claimed by ${esc(nm(c))}, finished by ${esc(nm(c.done))} on ${doneDate(c)}">finished</span>`;
  const mine = c.uid === O.user.uid;
  return `${no}<span class="badge claim${mine ? ' mine' : ''}" title="Claimed by ${esc(nm(c))} until ${until(c)}">${mine ? 'claimed by you' : 'claimed: ' + esc(nm(c))}</span>`;
}

function claimInfo(id) {
  if (!O.lineNo) return '';
  const c = claimOf(S.byId[id]);
  if (!c) return '';
  const what = `${c.group === 'story' ? 'missions' : 'lines'} ${rangeText(c)}`;
  if (c.done) return `<div class="sub claim-sub">Finished: ${what} (claimed by ${esc(nm(c))}, finished by ${esc(nm(c.done))} on ${doneDate(c)}). Nobody can claim it now.</div>`;
  const lock = c.uid === O.user.uid ? '' : O.isAdmin ? ' As an admin you can still change it.' : ` Only ${esc(nm(c))} and admins can change it.`;
  return `<div class="sub claim-sub${lock && !O.isAdmin ? ' locked' : ''}">${c.uid === O.user.uid ? 'You claimed' : `<b>${esc(nm(c))} claimed</b>`} ${what} until ${until(c)}.${lock}</div>`;
}

// "1-10, 14" -> [[1, 10], [14, 14]]
function parseRanges(text, max) {
  const out = [];
  for (const part of text.split(/[,\s]+/).filter(Boolean)) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!m) throw new Error(`"${part}" is not a number or a range like 1-10`);
    let [a, b] = [+m[1], +(m[2] ?? m[1])];
    if (a > b) [a, b] = [b, a];
    if (a < 1 || b > max) throw new Error(`${part} is outside 1-${max}`);
    out.push([a, b]);
  }
  if (!out.length) throw new Error('Type the numbers to claim, such as 1-10');
  return out;
}

async function claimRanges(group, text) {
  const max = group === 'story' ? Math.max(...O.missions) : O.groupSize[group];
  const ranges = parseRanges(text, max);
  const taken = [];
  const finished = [];
  for (const [a, b] of ranges) for (const c of Object.values(O.claims)) {
    if (c.group !== group || !live(c) || a > c.to || b < c.from) continue;
    const part = rangeText({from: Math.max(a, c.from), to: Math.min(b, c.to)});
    if (c.done) finished.push(part);
    else if (c.uid !== O.user.uid) taken.push(`${part} (${nm(c)})`);
  }
  if (finished.length) throw new Error(`Already finished, so nobody can claim them: ${unit(group).toLowerCase()}s ${finished.join(', ')}. Claim around them.`);
  if (taken.length) throw new Error(`Already claimed by someone else: ${unit(group).toLowerCase()}s ${taken.join(', ')}. Claim around them.`);
  // ranges you already hold need no new claim (Renew extends those)
  const mine = Object.values(O.claims).filter(c => c.group === group && live(c) && !c.done && c.uid === O.user.uid);
  const fresh = ranges.filter(([a, b]) => !mine.some(c => a >= c.from && b <= c.to));
  if (!fresh.length) throw new Error('You already hold that claim; use Renew to keep it longer.');
  const batch = fb.writeBatch(db);
  for (const [from, to] of fresh) batch.set(fb.doc(fb.collection(db, 'claims')), {uid: O.user.uid, n: O.name, e: O.email, t: now(), group, from, to});
  await batch.commit();
}

// ---------- the Claims tab ----------

function claimsTab() {
  const studioRenderTabs = window.renderTabs;
  window.renderTabs = function () {
    studioRenderTabs();
    const b = document.createElement('button');
    b.id = 'claims-tab'; b.className = O.claimsOpen ? 'active' : '';
    if (O.claimsOpen) $('#tabs').querySelectorAll('button').forEach(x => x.classList.remove('active'));
    b.innerHTML = 'Claims<small id="claims-tab-count"></small>';
    b.onclick = () => { O.claimsOpen = true; renderTabs(); renderClaims(); };
    $('#tabs').appendChild(b);
    renderClaimCount();
  };
  // any other tab closes the claims page
  $('#tabs').addEventListener('click', ev => {
    const b = ev.target.closest('button');
    if (b && b.id !== 'claims-tab' && O.claimsOpen) { O.claimsOpen = false; $('#claims-page').hidden = true; $('#app').hidden = false; }
  }, true);
  $('main').insertAdjacentHTML('beforeend', '<section id="claims-page" class="claims-page" hidden></section>');
  if (S.config) renderTabs();
}

function renderClaimCount() {
  const all = Object.values(O.claims).filter(live), n = all.filter(c => !c.done).length, d = all.length - n;
  const el = $('#claims-tab-count');
  if (el) el.textContent = [n ? `${fmt(n)} active` : '', d ? `${fmt(d)} finished` : ''].filter(Boolean).join(', ') || 'none';
}

function claimRows(list) {
  const names = c => {
    if (c.group !== 'story') return '';
    const all = []; for (let m = c.from; m <= c.to; m++) all.push(missionName(m)[1]);
    return ` <span class="muted">(${esc(all.slice(0, 4).join(', '))}${all.length > 4 ? `, … ${esc(all[all.length - 1])}` : ''})</span>`;
  };
  const row = ([cid, c]) => c.done
    ? `<li><b>${esc(rangeText(c))}</b>${names(c)} · <span class="badge claim done">finished</span> ${esc(nm(c))}'s claim, finished by ${esc(nm(c.done))} on ${doneDate(c)}
      ${O.canReview ? `<button data-reopen="${cid}" title="Take the finished mark off; nobody holds it then and anyone can claim it">Reopen</button>` : ''}</li>`
    : `<li><b>${esc(rangeText(c))}</b>${names(c)} · ${esc(nm(c))}, until ${until(c)}
      ${c.uid === O.user.uid ? `<button data-renew="${cid}" title="Keep it for another week from today">Renew</button>` : ''}
      ${c.uid === O.user.uid || O.canReview ? `<button data-release="${cid}">Release</button>` : ''}
      ${O.canReview ? `<button data-finish="${cid}" title="Mark it done for good: nobody can claim it again (Reopen undoes it)">${c.from === c.to ? 'Finish' : 'Finish all'}</button>` : ''}</li>`;
  const open = list.filter(([, c]) => !c.done), done = list.filter(([, c]) => c.done), g = list[0]?.[1].group;
  return (open.length ? `<ul class="claim-list">${open.map(row).join('')}</ul>` : '<p class="muted">Nothing claimed.</p>')
    + (done.length ? `<details class="finished-claims" data-finished="${g}"${O.finishedOpen?.[g] ? ' open' : ''}><summary>Finished (${fmt(done.length)})</summary>
      <table class="claim-table"><thead><tr><th>${g === 'story' ? 'Missions' : 'Lines'}</th>${g === 'story' ? '<th>Title</th>' : ''}<th>Claimed by</th><th>Finished by</th><th>Finished on</th><th></th></tr></thead>
      <tbody>${done.map(([cid, c]) => `<tr><td>${esc(rangeText(c))}</td>${g === 'story' ? `<td>${names(c).replace(/^ <span class="muted">\((.*)\)<\/span>$/, '$1')}</td>` : ''}
        <td>${esc(nm(c))}</td><td>${esc(nm(c.done))}</td><td>${doneDate(c)}</td>
        <td>${O.canReview ? `<button class="small" data-reopen="${cid}" title="Take the finished mark off; nobody holds it then and anyone can claim it">Reopen</button>` : ''}</td></tr>`).join('')}</tbody></table></details>` : '');
}

// Finish one mission (or line) of a claim: it becomes its own finished claim (same owner and date) and the rest of
// the claim stays as it was, split in two when the number is in the middle.
async function finishPart(cid, n) {
  const c = O.claims[cid];
  if (!c || c.done || n < c.from || n > c.to) return;
  const done = {e: O.email, n: O.name, t: now()};
  if (c.from === c.to) return fb.updateDoc(ref('claims', cid), {done});
  const batch = fb.writeBatch(db), part = (from, to, extra = {}) => ({uid: c.uid, n: c.n, e: c.e, t: c.t, group: c.group, from, to, ...extra});
  batch.set(fb.doc(fb.collection(db, 'claims')), part(n, n, {done}));
  if (n === c.from) batch.update(ref('claims', cid), {from: n + 1});
  else if (n === c.to) batch.update(ref('claims', cid), {to: n - 1});
  else { batch.update(ref('claims', cid), {to: n - 1}); batch.set(fb.doc(fb.collection(db, 'claims')), part(n + 1, c.to)); }
  await batch.commit();
}

function renderClaims() {
  $('#app').hidden = true;
  const page = $('#claims-page'); page.hidden = false;
  const active = Object.entries(O.claims).filter(([, c]) => live(c)).sort(([, a], [, b]) => !!a.done - !!b.done || a.from - b.from);
  const of = g => active.filter(([, c]) => c.group === g);
  const translatedIn = list => list.filter(e => translated(e) && !(S.project[e.id] || {}).mtl).length;
  const story = S.entries.filter(e => e.group === 'story' && !isHidden(e));
  const missionRows = O.missions.map(m => {
    const lines = story.filter(e => +e.mission === m), c = claimOf({group: 'story', mission: m});
    const cid = c && !c.done && O.canReview ? Object.keys(O.claims).find(k => O.claims[k] === c) : null;
    const [label, title] = missionName(m);
    return `<tr><td>${m}</td><td>${esc(title)}${label ? ` <span class="muted">${esc(label)} in game</span>` : ''}</td><td>${fmt(lines.length)}</td><td>${fmt(lines.filter(e => (S.project[e.id] || {}).mtl).length)}</td>
      <td>${c?.done ? `<span class="badge claim done">finished</span> ${esc(nm(c))}` : c ? `<span class="badge claim${c.uid === O.user.uid ? ' mine' : ''}">${c.uid === O.user.uid ? 'you' : esc(nm(c))}</span> until ${until(c)}${cid ? ` <button class="small" data-finish-one="${cid}" data-n="${m}" title="Mark this mission done for good: nobody can claim it again (Reopen undoes it)">Finish</button>` : ''}` : ''}</td></tr>`;
  }).join('');
  const others = S.config.groups.filter(([k]) => k !== 'story');
  page.innerHTML = `<h2>Claims</h2>
    <p>Claim what you are going to translate so nobody else starts on it. A claim lasts a week (Renew keeps it another week) and shows on
      every claimed line as a purple tag. When a reviewer marks a claim <b>finished</b>, nobody can claim those missions or lines again
      (a reviewer can Reopen it). Finished claims are listed in each section's <b>Finished</b> table (click it to open). ${O.canReview ? 'As a reviewer you can release or finish anyone\'s claim, a whole claim at once or one mission at a time in the mission list.' : ''}</p>
    <div class="claim-box"><h3>Story: by mission</h3>
      <form data-group="story" class="claim-form"><label>Missions to claim<input placeholder="for example 1-10, 14" autocomplete="off"></label>
        <button class="primary">Claim</button><span class="claim-error bad"></span></form>
      ${claimRows(of('story'))}
      <details open><summary>All ${O.missions.length} missions</summary><table class="claim-table"><thead><tr><th>Mission</th><th>Title</th><th>Lines</th><th>MTL</th><th>Claimed</th></tr></thead>
        <tbody>${missionRows}</tbody></table></details></div>
    ${others.map(([k, label]) => `<div class="claim-box"><h3>${esc(label)}: by line</h3>
      <p class="muted">${fmt(O.groupSize[k] || 0)} lines. Each line's number shows on its row in the ${esc(label)} tab ("line 12"); lines not in the game keep their numbers too, so some numbers are skipped in the list.</p>
      <form data-group="${k}" class="claim-form"><label>Lines to claim<input placeholder="for example 1-100" autocomplete="off"></label>
        <button class="primary">Claim</button><span class="claim-error bad"></span></form>
      ${claimRows(of(k))}</div>`).join('')}`;
  for (const f of page.querySelectorAll('.claim-form')) f.onsubmit = async ev => {
    ev.preventDefault();
    const err = f.querySelector('.claim-error'); err.textContent = '';
    try { await claimRanges(f.dataset.group, f.querySelector('input').value); flash('Claimed'); }
    catch (e) { err.textContent = e.message; }
  };
  for (const b of page.querySelectorAll('[data-release]')) b.onclick = () => fb.deleteDoc(ref('claims', b.dataset.release)).catch(e => alert(e.message));
  for (const b of page.querySelectorAll('[data-finish]')) b.onclick = () => fb.updateDoc(ref('claims', b.dataset.finish), {done: {e: O.email, n: O.name, t: now()}}).then(() => flash('Finished')).catch(e => alert(e.message));
  for (const b of page.querySelectorAll('[data-finish-one]')) b.onclick = () => finishPart(b.dataset.finishOne, +b.dataset.n).then(() => flash('Finished')).catch(e => alert(e.message));
  for (const d of page.querySelectorAll('[data-finished]')) d.ontoggle = () => { (O.finishedOpen ||= {})[d.dataset.finished] = d.open; };
  for (const b of page.querySelectorAll('[data-reopen]')) b.onclick = () => { if (confirm('Reopen this? The finished mark comes off and anyone can claim it again.')) fb.deleteDoc(ref('claims', b.dataset.reopen)).catch(e => alert(e.message)); };
  for (const b of page.querySelectorAll('[data-renew]')) b.onclick = () => fb.updateDoc(ref('claims', b.dataset.renew), {t: now()}).catch(e => alert(e.message));
}

// ---------- who is online ----------

function heartbeat() {
  if (!O.user || !O.access) return;
  fb.setDoc(ref('presence', O.user.uid), {n: O.name, e: O.email, id: studioOn() ? S.current || '' : '', t: now()}).catch(() => {});
}
function leave() { return O.user ? fb.deleteDoc(ref('presence', O.user.uid)).catch(() => {}) : Promise.resolve(); }
const fresh = p => p.t?.toMillis ? Date.now() - p.t.toMillis() < 180000 : true;
function colorOf(email) { let h = 0; for (const c of email || '') h = (h * 31 + c.charCodeAt(0)) % 360; return `hsl(${h} 70% 62%)`; }
function renderPresence() {
  const people = Object.values(O.presence).filter(fresh);
  $('#online').innerHTML = people.map(p => `<span class="who${p.e === O.email ? ' me-name' : ''}" title="${p.e === O.email ? 'You: click to change your username' : O.isAdmin ? esc(p.e) : esc(nm(p))}${p.id ? ' · on ' + esc(p.id) : ''}"><i style="background:${colorOf(p.e)}"></i>${esc(nm(p))}</span>`).join('');
}
setInterval(renderPresence, 60000);

// ---------- recent changes, line history and the team list ----------

const histName = h => / \(accepted by /.test(h.n || '') ? h.n : nm(h);
const fieldName = f => ({reviewed: 'reviewed', en: 'English', note: 'note', speaker: 'speaker name', face: 'portrait', credits: 'credits', import: 'import'}[f] || f);

$('#recent').onclick = async () => {
  showJob('<h3>Recent changes</h3><p>Loading…</p>');
  const snap = await fb.getDocs(fb.query(fb.collection(db, 'history'), fb.orderBy('t', 'desc'), fb.limit(150)));
  const items = snap.docs.map(d => d.data());
  showJob(`<h3>Recent changes</h3>${items.length ? `<div class="merge-list">${items.map(h => `<div class="merge-item"><div class="merge-head">
    <b>${O.byId[h.id] ? `<a href="#" data-goto="${esc(h.id)}">${esc(h.id)}</a>` : esc(h.id)}</b><span>${esc(histName(h))}, ${esc(when(h.t))} · ${esc(fieldName(h.field))}</span></div>
    ${h.field === 'credits' || h.field === 'import' ? `<div class="muted">${esc(h.new)}</div>` : textBox(h.new, 'new')}</div>`).join('')}</div>` : '<p>Nobody has changed anything online yet.</p>'}`);
  wireGoto();
};

async function lineHistory(id) {
  showJob(`<h3>History of ${esc(id)}</h3><p>Loading…</p>`);
  const snap = await fb.getDocs(fb.query(fb.collection(db, 'history'), fb.where('id', '==', id), fb.limit(100)));
  const items = snap.docs.map(d => d.data()).sort((a, b) => (b.t?.toMillis?.() || 0) - (a.t?.toMillis?.() || 0));
  showJob(`<h3>History of ${esc(id)}</h3>${items.length ? `<div class="merge-list">${items.map(h => `<div class="merge-item"><div class="merge-head">
    <b>${esc(fieldName(h.field))}</b><span>${esc(histName(h))}, ${esc(when(h.t))}</span></div><div class="merge-pair">${textBox(h.old)}${textBox(h.new, 'new')}</div></div>`).join('')}</div>`
    : '<p>No changes online yet.</p>'}<p class="muted">Last upload from the Studio:</p>${textBox(seedOf(id))}`);
}

$('#team').onclick = () => renderTeam();
const ROLES = [['admins', 'Admin'], ['reviewers', 'Reviewer'], ['editors', 'Editor']];
function renderTeam() {
  const a = O.access, names = {...(a.names || {}), ...(a.usernames || {})};
  const row = (email, role) => `<div><span>${esc(names[email] || '')} <code>${esc(email)}</code> · ${role}</span>
    ${email === O.email ? '<span class="muted">you</span>' : `<button data-rm="${esc(email)}">Remove</button>`}</div>`;
  showJob(`<h3>Team</h3><p>Only these Google accounts can open the script.</p>
    <ul><li><b>Editors</b> suggest changes; they go into the shared script once a reviewer or admin accepts them.</li>
      <li><b>Reviewers</b> accept, change or reject suggestions, and their own edits go straight in.</li>
      <li><b>Admins</b> do the same, and also change this list and upload packs.</li></ul>
    <div class="team-list">${ROLES.map(([k, word]) => (a[k] || []).map(e => row(e, word.toLowerCase())).join('')).join('')}</div>
    <div class="team-add"><label>Google account email<input id="add-email" type="email" placeholder="name@gmail.com"></label>
      <label>Role<select id="add-role">${ROLES.slice().reverse().map(([k, word]) => `<option value="${k}">${word}</option>`).join('')}</select></label>
      <button id="add" class="primary">Add or change role</button></div>`);
  const without = email => Object.fromEntries(ROLES.map(([k]) => [k, (a[k] || []).filter(x => x !== email)]));
  $('#add').onclick = async () => {
    const email = $('#add-email').value.trim().toLowerCase(), role = $('#add-role').value;
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return alert('That does not look like an email address.');
    if (email === O.email && role !== 'admins') return alert('You can\'t take away your own admin role.');
    const next = without(email);
    next[role].push(email);
    await fb.updateDoc(ref('meta', 'access'), next); O.access = {...a, ...next}; renderTeam();
  };
  for (const b of document.querySelectorAll('[data-rm]')) b.onclick = async () => {
    if (!confirm(`Remove ${b.dataset.rm} from the team?`)) return;
    const next = without(b.dataset.rm);
    await fb.updateDoc(ref('meta', 'access'), next); O.access = {...a, ...next}; renderTeam();
  };
}

// before the Studio's page is loaded, its helpers are not there yet
const textBox = (t, cls = '') => t ? `<div class="merge-text ${cls}">${esc(t)}</div>` : '<div class="merge-text none">(empty)</div>';
// app.js's S is a global const, so it is not window.S
const studioOn = () => typeof S !== 'undefined' && O.wrapped;
function showJob(html) { if (studioOn()) window.showJob(html); else showGate(html); }
function wireGoto() { if (studioOn()) window.wireGoto(); }

// ---------- uploading a pack from the desktop Studio ----------

$('#upload').onclick = () => $('#pack-file').click();
$('#pack-file').onchange = async ev => {
  const file = ev.target.files[0];
  ev.target.value = '';
  if (!file) return;
  let pack;
  try { pack = JSON.parse(await file.text()); } catch { return alert('That file is not an Online pack (not JSON).'); }
  if (pack.format !== 'fm2089-online-script' || pack.version !== 2) {
    return alert('That file is not an Online pack from this version. Save a new one with the desktop Studio\'s Online pack button.');
  }
  showJob('<h3>Uploading the script…</h3><p id="up-status">Preparing…</p>');
  try {
    const kept = await uploadPack(pack, msg => { const s = $('#up-status'); if (s) s.textContent = msg; });
    showJob(`<h3 class="ok">Script uploaded</h3><p>${fmt(pack.entries.length)} entries from the pack made ${esc(pack.made)}.
      ${kept ? `${fmt(kept)} line${kept === 1 ? '' : 's'} changed online kept ${kept === 1 ? 'its' : 'their'} online text.` : 'No lines had online changes to keep.'}</p>`);
  } catch (err) {
    showJob(`<h3 class="bad">Upload failed</h3><p>${esc(err.message)}</p>`);
  }
};

// A note changed online keeps its online text, but its "Literal:" (or older "EN2:") line gives way to the pack's "EN2:"
// line, the wording of the group sheet's EN2 column
const REFERENCE_LINE = /^(Literal|EN2): .*$/m;
function mergeNote(cur, seed, fresh) {
  if (cur === seed) return fresh;
  const en2 = (/^EN2: .*$/m.exec(fresh) || [])[0];
  if (!en2) return cur;
  return REFERENCE_LINE.test(cur) ? cur.replace(REFERENCE_LINE, () => en2) : (cur ? cur + '\n' : '') + en2;
}

// Lines nobody changed online take the pack's text and flags; lines changed online keep theirs. The English and the note are
// compared separately, so a change to one doesn't hold back the other. Either way the pack's
// text becomes the new "last upload" that Export script compares against.
async function uploadPack(pack, status) {
  const byFile = {};
  pack.entries.forEach((e, pos) => { (byFile[e.file] ||= []).push({...e, pos}); });
  let kept = 0;
  const flags = p => ['done', 'mtl', 'edited', 'hidden'].map(f => JSON.stringify(p[f] ?? null)).join();
  const docs = Object.entries(byFile).map(([file, entries]) => {
    const old = O.files[file] || {};
    const d = {entries, seed: {}, seedNote: {}, seedFlags: {}, by: old.by || {}, reviewed: old.reviewed || {}};
    for (const f of FIELDS) d[f] = {};
    for (const e of entries) {
      const t = pack.text[e.id] || {}, cur = {};
      for (const f of FIELDS) if ((old[f] || {})[e.id] !== undefined) cur[f] = old[f][e.id];
      const enChanged = old.entries && (cur.en || '') !== ((old.seed || {})[e.id] || '');
      const flagsChanged = old.entries && flags(cur) !== ((old.seedFlags || {})[e.id] ?? flags({}));
      const pick = {...(enChanged || (flagsChanged && (cur.en || '') === (t.en || '')) ? cur : t)};
      pick.note = old.entries ? mergeNote(cur.note || '', (old.seedNote || {})[e.id] || '', t.note || '') : t.note;
      if (enChanged && (cur.en || '') !== (t.en || '')) kept++;
      for (const f of FIELDS) if (pick[f] !== undefined && pick[f] !== '') d[f][e.id] = pick[f];
      if (t.en) d.seed[e.id] = t.en;
      if (t.note) d.seedNote[e.id] = t.note;
      d.seedFlags[e.id] = flags(t);
    }
    return [file, d];
  });
  for (let i = 0; i < docs.length; i += 6) {
    status(`Saving files ${i + 1}-${Math.min(i + 6, docs.length)} of ${docs.length}…`);
    const batch = fb.writeBatch(db);
    for (const [file, d] of docs.slice(i, i + 6)) batch.set(ref('files', file), d);
    await batch.commit();
  }
  status('Saving speakers, portraits and credits…');
  const sp = O.speakers || {};
  const merge = (cur = {}, seed, fresh = {}) => {
    const out = {};
    for (const k of new Set([...Object.keys(fresh), ...Object.keys(cur)])) {
      const v = seed && (cur[k] || '') !== (seed[k] || '') ? cur[k] : fresh[k];
      if (v) out[k] = v;
    }
    return out;
  };
  await fb.setDoc(ref('meta', 'speakers'), {en: merge(sp.en, sp.seed, pack.speakers), seed: pack.speakers,
    faces: merge(sp.faces, sp.facesSeed, pack.faces), facesSeed: pack.faces, by: sp.by || {}});
  const pr = O.project || {}, same = (a, b) => JSON.stringify(a ?? {}) === JSON.stringify(b ?? {});
  await fb.setDoc(ref('meta', 'project'), {
    settings: pr.settingsSeed && !same(pr.settings, pr.settingsSeed) ? pr.settings : pack.settings, settingsSeed: pack.settings,
    credits: pr.creditsSeed && !same(pr.credits, pr.creditsSeed) ? pr.credits : pack.project_credits, creditsSeed: pack.project_credits,
    images: pack.images || {}});
  await fb.setDoc(ref('meta', 'font'), {json: JSON.stringify(pack.font)});
  await fb.setDoc(ref('meta', 'portraits'), {json: JSON.stringify(pack.portraits)});
  const layout = {groups: pack.groups, dialogue_groups: pack.dialogue_groups, screen_width: pack.screen_width, hero: pack.hero,
    controls: pack.controls, control_range: pack.control_range, default_speakers: pack.default_speakers, default_faces: pack.default_faces,
    credits: pack.credits, ...(pack.links ? {links: pack.links, similar: pack.similar || []} : {})};
  await fb.setDoc(ref('meta', 'script'), {version: 2, made: pack.made, layout: JSON.stringify(layout), uploaded: {n: O.name, e: O.email, t: now()}});
  return kept;
}
