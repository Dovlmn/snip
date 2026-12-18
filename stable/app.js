import { openAudio, joinAudio } from './cutter.js';

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const audio = $('#audio');
const COLORS = ['#C4572E', '#3E7C8C', '#D99A2B', '#6F8A45', '#8E5E9E', '#B5475B', '#4F74A8', '#9A6E44'];
const SPEEDS = [1, 1.25, 1.5, 1.75, 2];
const NATIVE = !!(window.androidBridge || (window.Capacitor && window.Capacitor.getPlatform && window.Capacitor.getPlatform() === 'android'));
let N = null; // native bridge (Android app only)

/* ---------- local storage (IndexedDB, on this device only) ---------- */
const dbp = new Promise((res, rej) => {
  const r = indexedDB.open('snip', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('projects', { keyPath: 'id' }); r.result.createObjectStore('kv'); };
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
});
async function tx(store, mode, fn) {
  const db = await dbp;
  return new Promise((res, rej) => { const t = db.transaction(store, mode); const r = fn(t.objectStore(store));
    t.oncomplete = () => res(r && r.result); t.onerror = () => rej(t.error); });
}
const dbPut = p => tx('projects', 'readwrite', s => s.put(p));
const dbGet = id => tx('projects', 'readonly', s => s.get(id));
const dbAll = () => tx('projects', 'readonly', s => s.getAll());
const dbDel = id => tx('projects', 'readwrite', s => s.delete(id));
const kvGet = k => tx('kv', 'readonly', s => s.get(k));
const kvSet = (k, v) => tx('kv', 'readwrite', s => s.put(v, k));

/* ---------- state ---------- */
let src = null, url = null, P = null;
let openId = null;        // segment awaiting its end
let previewEnd = null;    // stop time when previewing
let editId = null;        // segment open in the zoom editor
let settings = { preroll: 3, naming: 'full', speed: 1, importMode: 'ask' };
let saveT = null, actMain = null, lastCur = null;

const fmt = t => { t = Math.max(0, t || 0); const h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60), s = Math.floor(t % 60);
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0'); };
const fmtF = t => fmt(t) + '.' + Math.floor(((t || 0) % 1) * 10);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const dur = () => (src && src.duration) || audio.duration || 0;
const now = () => audio.currentTime || 0;
const uid = () => Math.random().toString(36).slice(2, 9);
const colorOf = i => COLORS[i % COLORS.length];
const segIndex = s => P.segs.indexOf(s);
const segEnd = s => s.end ?? now();
const curSeg = () => { const t = now(); return P && P.segs.find(s => t >= s.start && t < segEnd(s)); };

function save() { clearTimeout(saveT); saveT = setTimeout(() => { if (P) { P.pos = now(); P.updated = Date.now(); dbPut(P); if (libItem && typeof scheduleBackup === 'function') scheduleBackup(20000); } }, 400); }
function toast(msg, action, fn, ms = 3500) {
  const t = $('#toast'); t.innerHTML = ''; t.append(msg);
  if (action) { const b = document.createElement('button'); b.textContent = action; b.onclick = () => { t.hidden = true; fn(); }; t.append(b); }
  t.hidden = false; clearTimeout(t._h); t._h = setTimeout(() => t.hidden = true, ms);
}
const busy = (on, text) => { $('#busy').hidden = !on; if (text) $('#busy-text').textContent = text; };
const vibrate = p => { try { navigator.vibrate && navigator.vibrate(p); } catch (e) { } };

/* ---------- loudness map: decode small cut-outs locally, fall back to frame sizes ---------- */
let decodeOK = true, decodeWorked = false, dq = Promise.resolve();
const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
function decodeRms(t0, t1, n, urgent) { // decodes run one at a time; the zoom view jumps the queue
  const job = () => decodeRmsNow(t0, t1, n);
  if (urgent) return job();
  const p = dq.then(job); dq = p.catch(() => { }); return p;
}
async function decodeRmsNow(t0, t1, n) {
  const blob = await src.cut(t0, t1); const ab = await blob.arrayBuffer(); const ctx = new OAC(1, 1, 44100);
  const buf = await new Promise((res, rej) => { const p = ctx.decodeAudioData(ab, res, rej); if (p && p.then) p.then(res, rej); });
  decodeWorked = true;
  const ch = buf.getChannelData(0); const out = new Float32Array(n); const per = ch.length / n;
  for (let k = 0; k < n; k++) { const a = Math.floor(k * per), b = Math.floor((k + 1) * per); let ss = 0;
    for (let i = a; i < b; i += 4) ss += ch[i] * ch[i]; const rms = Math.sqrt(ss / Math.max(1, (b - a) / 4));
    out[k] = clamp((20 * Math.log10(rms + 1e-9) + 52) / 46, 0, 1); }
  return out;
}
async function loudness(t0, t1, n, onPart) {
  if (decodeOK) try {
    if (t1 - t0 <= 300) return await decodeRms(t0, t1, n, true);
    const out = new Float32Array(n); const step = (t1 - t0) / n; let fails = 0;
    for (let k = 0; k < n; k++) { const c = t0 + (k + 0.5) * step;
      try { out[k] = (await decodeRms(Math.max(0, c - 0.35), Math.min(dur(), c + 0.35), 1))[0]; }
      catch (e) { if (++fails > 5 && fails > k / 2) throw e; out[k] = k ? out[k - 1] : 0; }
      if (onPart && k % 6 === 5) onPart(out); }
    return out;
  } catch (e) { if (!decodeWorked) decodeOK = false; }
  return src.activity ? src.activity(t0, t1, n) : new Float32Array(n).fill(0.5);
}

/* ---------- updating the installed app (the part that a web update cannot change) ---------- */
let APP = null;
const apkUrl = ch => 'https://github.com/Dovlmn/snip-android/releases/latest/download/' + (ch === 'stable' ? 'regaechad.apk' : 'snip.apk');
async function checkAppUpdate() {
  APP = await N.appInfo();
  let need = 0; try { need = (await (await fetch('version.json', { cache: 'no-store' })).json()).apk || 0; } catch (e) { }
  if (!APP || (need && APP.versionCode < need)) showUpdate(APP);
}
function showUpdate(info) {
  $('#update-note').hidden = false;
  $('#update-go').onclick = async () => {
    if (!info) { location.href = apkUrl('dev'); return; }
    try {
      busy(true, 'מוריד את הגרסה החדשה…');
      const r = await N.updateApk(apkUrl(info.channel)); busy(false);
      if (r.needPermission) toast('מאשרים "התקנה ממקור זה" לרגע אחד, חוזרים לכאן ולוחצים שוב "עדכון עכשיו"', null, null, 10000);
    } catch (e) { busy(false); toast('העדכון נכשל: ' + (e.message || e), null, null, 8000); }
  };
}

/* ---------- first run: terms, then the permissions the app needs, one at a time ---------- */
async function firstRun() {
  if (await kvGet('welcomed')) return;
  const w = $('#welcome'); w.hidden = false;
  const go = n => { if (n === 'done') { w.hidden = true; kvSet('welcomed', Date.now()); renderHome(); return; }
    if (n === '3' && BK && BK.on) return go('done');
    $$('.w-step').forEach(s => s.hidden = s.dataset.step !== n); w.scrollTop = 0; };
  $$('#welcome [data-next]').forEach(b => b.onclick = () => go(b.dataset.next));
  $('#w-audio').onclick = async () => { const ok = await N.askAudio(); if (!ok) toast('אפשר לאשר את זה גם אחר כך, כשמייבאים מהרשמקול'); go('3'); };
  $('#w-backup').onclick = async () => { await pickBackup(); go('done'); };
}

/* ---------- choosers (one sheet for menus and confirmations) ---------- */
function choose(title, opts, text) {
  return new Promise(res => {
    const sh = $('#choose-sheet'), box = $('#choose-opts');
    $('#choose-title').textContent = title;
    $('#choose-text').hidden = !text; $('#choose-text').textContent = text || '';
    box.innerHTML = '';
    const done = v => { sh.hidden = true; sh.onclick = null; res(v); };
    for (const o of opts) {
      const b = document.createElement('button');
      b.className = 'choose-btn' + (o.danger ? ' danger' : '') + (o.main ? ' main' : '');
      b.innerHTML = '<b></b>' + (o.sub ? '<small></small>' : '');
      b.querySelector('b').textContent = o.label; if (o.sub) b.querySelector('small').textContent = o.sub;
      b.onclick = () => done(o.value); box.append(b);
    }
    const c = document.createElement('button'); c.className = 'choose-btn cancel'; c.innerHTML = '<b>ביטול</b>'; c.onclick = () => done(null); box.append(c);
    sh.onclick = e => { if (e.target === sh) done(null); };
    sh.hidden = false;
  });
}

/* ---------- browser version: recent files ---------- */
async function renderRecent() {
  if (NATIVE) { $('#recent-wrap').hidden = true; return; }
  const all = (await dbAll()).sort((a, b) => b.updated - a.updated);
  $('#recent-wrap').hidden = !all.length;
  const ul = $('#recent'); ul.innerHTML = '';
  for (const p of all) {
    const li = document.createElement('li');
    li.innerHTML = `<div class="rt"><b></b><span></span></div><button class="more" aria-label="מחק">🗑</button>`;
    li.querySelector('b').textContent = p.title || p.fileName;
    li.querySelector('span').textContent = `${p.segs.length} קטעים · ${new Date(p.updated).toLocaleDateString('he-IL')} · ${p.fileName}`;
    li.querySelector('.rt').onclick = () => { toast(`בחר את הקובץ "${p.fileName}"`); $('#filepick').click(); };
    li.querySelector('button').onclick = async () => {
      await dbDel(p.id); renderRecent();
      toast('הסימונים נמחקו', 'בטל', async () => { await dbPut(p); renderRecent(); });
    };
    ul.append(li);
  }
}

/* ---------- names ---------- */
const baseName = n => n.replace(/\.[^.]+$/, '');
const extOf = n => (n.match(/\.[^.]+$/) || ['.m4a'])[0];
const BAD = /[\\/:*?"<>|]/;
function askName(title, initial, okText) {
  return new Promise(res => {
    const inp = $('#name-input'), err = $('#name-err');
    $('#name-title').textContent = title; $('#name-ok').textContent = okText || 'שמור';
    inp.value = initial; err.textContent = ''; $('#name-sheet').hidden = false;
    setTimeout(() => { inp.focus(); inp.select(); }, 50);
    const done = v => { $('#name-sheet').hidden = true; inp.onkeydown = null; res(v); };
    $('#name-ok').onclick = () => { const v = inp.value.trim();
      if (!v) { err.textContent = 'צריך לכתוב שם'; return; }
      if (BAD.test(v)) { err.textContent = 'בשם אסור להשתמש בתווים \\ / : * ? " < > |'; return; }
      done(v); };
    $('#name-cancel').onclick = () => done(null);
    inp.onkeydown = e => { if (e.key === 'Enter') $('#name-ok').click(); };
  });
}
// marks are kept per file name + size, so they move with a renamed file
async function moveMarks(oldId, newName, size, oldBase, newBase) {
  const p = await dbGet(oldId); if (!p) return;
  await dbDel(oldId);
  p.id = newName + '|' + size; p.fileName = newName; if (p.title === oldBase) p.title = newBase;
  await dbPut(p);
}
const mimeOf = n => /\.mp3$/i.test(n) ? 'audio/mpeg' : /\.wav$/i.test(n) ? 'audio/wav' : 'audio/mp4';
const dateText = d => new Date(d).toLocaleDateString('he-IL', { day: 'numeric', month: 'numeric', year: '2-digit' });
const timeText = d => new Date(d).toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' });

/* ================= the library (Android app) =================
 * The recordings themselves sit in the app's private storage; LIB is their catalogue
 * (names, folders, dates), saved next to them as index.json. */
let LIB = { v: 1, folders: [], items: [] }, libOK = false, folderView = null, libLimit = 30, libItem = null;
const FOLDER_SVG = '<svg class="ic-folder" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h3.6l2 2.2h7.4A2.5 2.5 0 0 1 21 9.7v7.8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z"/></svg>';
const FOLDER_COLORS = ['#C4572E', '#3E7C8C', '#D99A2B', '#6F8A45', '#8E5E9E', '#B5475B', '#4F74A8', '#9A6E44'];
let libSaving = Promise.resolve();
function saveLib() { const snap = JSON.parse(JSON.stringify(LIB)); libSaving = libSaving.then(() => N.libSaveIndex(snap)).catch(e => toast('שמירת הספרייה נכשלה: ' + (e.message || e), null, null, 7000)); scheduleBackup(2500); return libSaving; }

/* ---------- automatic backup: mirrors the library into a folder the user chose ---------- */
let BK = null, bkTimer = null, bkRunning = null;
function scheduleBackup(ms) { if (!BK || !BK.on) return; clearTimeout(bkTimer); bkTimer = setTimeout(runBackup, ms); }
async function runBackup(loud) {
  clearTimeout(bkTimer); if (!BK || !BK.on) return;
  if (bkRunning) { await bkRunning.catch(() => { }); }
  bkRunning = (async () => {
    await libSaving;
    const keys = new Set(LIB.items.map(i => i.name + '|' + i.size));
    const marks = (await dbAll()).filter(p => keys.has(p.id));
    const r = await N.backupSync(LIB, marks); BK.last = r.last; renderBackup();
    if (loud) toast(r.copied ? `הגיבוי עודכן (${r.copied} הקלטות חדשות)` : 'הגיבוי מעודכן');
  })();
  try { await bkRunning; } catch (e) {
    const info = await N.backupInfo(); if (info) BK = info; renderBackup();
    toast(BK && !BK.on ? 'אין יותר גישה לתיקיית הגיבוי. צריך לבחור אותה שוב בהגדרות.' : 'הגיבוי נכשל: ' + (e.message || e), null, null, 8000);
  } finally { bkRunning = null; }
}
const agoText = t => { if (!t) return 'עוד לא'; const m = Math.round((Date.now() - t) / 60000);
  return m < 1 ? 'עכשיו' : m < 60 ? `לפני ${m} דק׳` : new Date(t).toLocaleString('he-IL', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' }); };
function renderBackup() {
  const sup = !!BK;
  $('#home-settings').hidden = !libOK; $('#backup-sec').hidden = !sup;
  $('#backup-note').hidden = !sup || BK.on || !LIB.items.length || folderView !== null;
  $('#restore-empty').hidden = !sup || LIB.items.length > 0;
  if (!sup) return;
  const st = $('#bk-status'); st.innerHTML = '';
  if (BK.on) { st.append('פעיל. תיקייה: '); const b = document.createElement('b'); b.textContent = BK.folder; st.append(b, document.createElement('br'), 'עדכון אחרון: ' + agoText(BK.last)); }
  else st.textContent = 'כבוי. בוחרים תיקייה בטלפון (אפשר ליצור חדשה, למשל "גיבוי רגע אחד"), ומשם הגיבוי מתעדכן לבד. התיקייה נשארת גם אם האפליקציה נמחקת.';
  $('#bk-pick').textContent = BK.on ? 'החלפת תיקייה' : 'בחירת תיקייה';
  $('#bk-now').hidden = !BK.on; $('#bk-restore').hidden = !BK.on;
}
async function pickBackup() {
  let r; try { r = await N.backupPick(); } catch (e) { if (!String(e.message || e).includes('cancel')) toast('בחירת התיקייה נכשלה: ' + (e.message || e), null, null, 7000); return; }
  BK = Object.assign(BK || {}, r, { on: true }); renderBackup();
  if (r.hasBackup && !LIB.items.length) {
    const ok = await choose('נמצא גיבוי בתיקייה', [{ label: 'שחזור הספרייה מהגיבוי', value: true, main: true }], 'בתיקייה הזו כבר יש גיבוי של רגע אחד. לשחזר ממנו את ההקלטות, התיקיות והרגעים שסימנת?');
    if (ok) return restoreBackup();
  } else if (r.hasBackup) {
    const v = await choose('בתיקייה הזו כבר יש גיבוי', [{ label: 'לשחזר ממנו מה שחסר כאן', value: 'restore', main: true }, { label: 'לגבות לתוכה את הספרייה הנוכחית', sub: 'הגיבוי הקודם יוחלף', value: 'sync' }]);
    if (v === 'restore') return restoreBackup();
    if (!v) return;
  }
  busy(true, 'מגבה את הספרייה…'); await runBackup(true); busy(false);
}
async function restoreBackup() {
  busy(true, 'משחזר מהגיבוי…');
  try {
    const r = await N.backupRestore();
    const have = new Set(LIB.items.map(i => i.id)), haveF = new Set(LIB.folders.map(f => f.id));
    let n = 0;
    for (const f of r.index.folders || []) if (!haveF.has(f.id)) LIB.folders.push(f);
    for (const it of r.index.items || []) if (!have.has(it.id)) { LIB.items.push(it); n++; }
    for (const p of r.marks || []) { const cur = await dbGet(p.id); if (!cur || (p.updated || 0) > (cur.updated || 0)) await dbPut(p); }
    await N.libSaveIndex(LIB); busy(false); renderHome();
    toast(n ? (n === 1 ? 'שוחזרה הקלטה אחת' : `שוחזרו ${n} הקלטות`) : 'הכול כבר היה כאן. לא היה מה לשחזר.', null, null, 5000);
    scheduleBackup(1500);
  } catch (e) { busy(false); toast('השחזור נכשל: ' + (e.message || e), null, null, 8000); }
}
$('#bk-setup').onclick = () => pickBackup();
$('#bk-pick').onclick = () => { $('#sheet').hidden = true; pickBackup(); };
$('#bk-now').onclick = async () => { $('#sheet').hidden = true; busy(true, 'מגבה…'); await runBackup(true); busy(false); };
$('#bk-restore').onclick = () => { $('#sheet').hidden = true; restoreBackup(); };
$('#restore-empty').onclick = async () => { if (BK && BK.on) return restoreBackup();
  pickBackup(); };
$('#home-settings').onclick = () => $('#settings-btn').onclick();
document.addEventListener('visibilitychange', () => { if (document.hidden && bkTimer) runBackup(); });
const folderOf = id => LIB.folders.find(f => f.id === id);
const folderName = id => (folderOf(id) || {}).name || '';
const inFolder = id => LIB.items.filter(i => (i.folder || '') === id);
const byDate = (a, b) => (b.date || b.added) - (a.date || a.added);
function addItem(info, meta) {
  const it = { id: uid() + uid(), file: info.file, size: info.size, name: meta.name, folder: meta.folder || '', date: meta.date || Date.now(), dur: meta.dur || 0, added: Date.now() };
  LIB.items.push(it); return it;
}

async function renderHome() {
  if (!libOK) return;
  const saved = new Map((await dbAll()).map(p => [p.id, p]));
  const fv = folderView;
  $('#folder-head').hidden = fv === null; $('#folders-sec').hidden = fv !== null || joinMode || !LIB.items.length && !LIB.folders.length;
  $('#import-dock').hidden = joinMode; document.body.classList.toggle('in-folder', fv !== null);
  if (fv !== null) {
    $('#folder-title').textContent = fv === '' ? 'ללא תיקייה' : folderName(fv);
    const n = inFolder(fv).length; $('#folder-sub').textContent = n === 1 ? 'הקלטה אחת' : `${n} הקלטות`;
    $('#folder-more').hidden = fv === '';
  }
  // folder tiles
  const box = $('#folders'); box.innerHTML = '';
  const tiles = [...LIB.folders].sort((a, b) => a.name.localeCompare(b.name, 'he')).map(f => ({ id: f.id, name: f.name, color: f.color }));
  if (inFolder('').length && LIB.folders.length) tiles.push({ id: '', name: 'ללא תיקייה', color: null });
  for (const f of tiles) {
    const items = inFolder(f.id).sort(byDate);
    const b = document.createElement('button'); b.className = 'folder'; b.dataset.fid = f.id;
    b.innerHTML = '<span class="fi"></span><span class="ft"><b></b><small></small></span>';
    const fi = b.querySelector('.fi');
    fi.textContent = f.color === null ? '…' : (f.name.trim()[0] || '?');
    fi.style.setProperty('--c', f.color === null ? 'var(--mut)' : FOLDER_COLORS[(f.color || 0) % FOLDER_COLORS.length]);
    b.querySelector('b').textContent = f.name;
    b.querySelector('small').textContent = items.length ? (items.length === 1 ? 'הקלטה אחת' : items.length + ' הקלטות') : 'ריקה';
    b.onclick = () => { folderView = f.id; libLimit = 30; pushNav(); renderHome(); window.scrollTo(0, 0); };
    box.append(b);
  }
  if (!tiles.length) box.innerHTML = '<p class="hint folders-hint">אפשר לפתוח תיקייה לכל מטופל ולשמור בה את הפגישות שלו.</p>';
  else if (!settings.dragTip && LIB.items.length) box.insertAdjacentHTML('beforeend', '<p class="hint drag-tip">טיפ: לוחצים לחיצה ארוכה על הקלטה וגוררים אותה אל תיקייה.</p>');

  // recordings
  const list = (fv === null ? [...LIB.items] : inFolder(fv)).sort(byDate);
  $('#items-title').textContent = fv === null ? 'הקלטות אחרונות' : 'הקלטות';
  $('#lib-join').hidden = list.length < 2 && !joinMode;
  $('#lib-join').textContent = joinMode ? 'ביטול' : 'חיבור הקלטות';
  $('#join-hint').hidden = !joinMode;
  const ul = $('#lib-list'); ul.innerHTML = '';
  const shown = list.slice(0, libLimit);
  for (const it of shown) {
    const li = document.createElement('li'); li.dataset.id = it.id;
    const p = saved.get(it.name + '|' + it.size);
    li.innerHTML = '<div class="nt"><b></b><span></span></div>';
    li.querySelector('b').textContent = baseName(it.name);
    const parts = [dateText(it.date), timeText(it.date)]; if (it.dur) parts.push(fmt(it.dur));
    li.querySelector('span').textContent = parts.join(' · ');
    if (fv === null && it.folder) { const fl = document.createElement('em'); fl.className = 'fl'; fl.innerHTML = FOLDER_SVG; fl.append(folderName(it.folder)); li.querySelector('.nt').append(fl); }
    if (p && p.segs.length) { const b = document.createElement('span'); b.className = 'badge'; b.textContent = p.segs.length === 1 ? 'רגע אחד' : `${p.segs.length} רגעים`; li.append(b); }
    if (joinMode) li.insertAdjacentHTML('afterbegin', '<span class="sel"></span>');
    else { if (fv === null && tiles.length) dragToFolder(li, it); const mb = document.createElement('button'); mb.className = 'more'; mb.textContent = '⋯'; mb.setAttribute('aria-label', 'פעולות');
      mb.onclick = ev => { ev.stopPropagation(); itemMenu(it); }; li.append(mb); }
    li.onclick = () => {
      if (li.dataset.dragged) return;
      if (joinMode) { if (picked.has(it.id)) picked.delete(it.id); else picked.set(it.id, it); renderJoinState(); return; }
      openLib(it);
    };
    ul.append(li);
  }
  $('#lib-more').hidden = list.length <= libLimit;
  $('#lib-more').textContent = `הצג את כל ${list.length} ההקלטות`;
  const empty = !list.length;
  $('#lib-empty').hidden = !empty; $('#items-head').hidden = empty; ul.hidden = empty;
  if (empty) {
    $('#empty-title').textContent = fv === null ? 'הספרייה עוד ריקה' : 'אין עדיין הקלטות בתיקייה';
    $('#empty-text').textContent = fv === null
      ? 'מייבאים לכאן את הקלטות הפגישות. מכאן הן נשמרות רק באפליקציה, ואפשר לסדר אותן בתיקייה לכל מטופל.'
      : 'לוחצים "ייבוא הקלטה" כדי להוסיף לכאן פגישות, או מעבירים לכאן הקלטה מהספרייה דרך ⋯.';
  }
  renderJoinState(); renderBackup();
}
$('#lib-more').onclick = () => { libLimit = 1e9; renderHome(); };

/* drag a recording onto a folder: long-press, then move the finger */
let drag = null;
function dragToFolder(li, it) {
  li.addEventListener('touchstart', e => {
    if (e.touches.length !== 1 || e.target.closest('.more')) return;
    const t = e.touches[0], x0 = t.clientX, y0 = t.clientY;
    const timer = setTimeout(() => startDrag(li, it, x0, y0), 380);
    const cancel = ev => { const u = ev.touches && ev.touches[0];
      if (!drag && (!u || Math.hypot(u.clientX - x0, u.clientY - y0) > 9)) { clearTimeout(timer); off(); } };
    const end = () => { clearTimeout(timer); off(); };
    const off = () => { li.removeEventListener('touchmove', cancel); li.removeEventListener('touchend', end); li.removeEventListener('touchcancel', end); };
    li.addEventListener('touchmove', cancel, { passive: true }); li.addEventListener('touchend', end); li.addEventListener('touchcancel', end);
  }, { passive: true });
}
function startDrag(li, it, x, y) {
  vibrate(18);
  const g = document.createElement('div'); g.className = 'drag-ghost';
  g.innerHTML = '<span class="dg-dot"></span><b></b>'; g.querySelector('b').textContent = baseName(it.name);
  document.body.append(g); li.classList.add('dragging'); document.body.classList.add('is-dragging');
  drag = { it, li, g, x, y, over: null, raf: 0 };
  moveDrag(x, y); drag.raf = requestAnimationFrame(autoScroll);
}
function moveDrag(x, y) {
  drag.x = x; drag.y = y; drag.g.style.transform = `translate(${x}px, ${y}px)`;
  const el = document.elementFromPoint(x, y); const f = el && el.closest('.folder');
  if (f !== drag.over) { if (drag.over) drag.over.classList.remove('drop'); drag.over = f; if (f) { f.classList.add('drop'); vibrate(8); } }
}
function autoScroll() {
  if (!drag) return;
  const h = innerHeight, y = drag.y; let v = 0;
  if (y < 130) v = -Math.ceil((130 - y) / 8); else if (y > h - 150) v = Math.ceil((y - (h - 150)) / 8);
  if (v) { scrollBy(0, v); moveDrag(drag.x, drag.y); }
  drag.raf = requestAnimationFrame(autoScroll);
}
async function endDrag(drop) {
  const d = drag; drag = null; cancelAnimationFrame(d.raf);
  d.g.remove(); d.li.classList.remove('dragging'); document.body.classList.remove('is-dragging');
  if (d.over) d.over.classList.remove('drop');
  d.li.dataset.dragged = '1'; setTimeout(() => delete d.li.dataset.dragged, 400);
  if (!drop || !d.over) return;
  const fid = d.over.dataset.fid;
  if ((d.it.folder || '') === fid) return toast('ההקלטה כבר בתיקייה הזו');
  const was = d.it.folder || ''; d.it.folder = fid;
  if (!settings.dragTip) { settings.dragTip = true; kvSet('settings', settings); }
  await saveLib(); renderHome();
  toast(fid ? 'הועבר ל' + folderName(fid) : 'הועבר ל"ללא תיקייה"', 'בטל', async () => { d.it.folder = was; await saveLib(); renderHome(); });
}
document.addEventListener('touchmove', e => { if (!drag) return; e.preventDefault(); const t = e.touches[0]; moveDrag(t.clientX, t.clientY); }, { passive: false });
document.addEventListener('touchend', () => { if (drag) endDrag(true); });
document.addEventListener('touchcancel', () => { if (drag) endDrag(false); });
$('#folder-back').onclick = () => uiBack();

async function openLib(it) {
  busy(true, 'פותח את ההקלטה…');
  try { const f = await N.libOpen(it); busy(false); libItem = it; loadFile(f); }
  catch (e) { busy(false); toast('לא הצלחתי לפתוח את ההקלטה: ' + (e && (e.message || e)), null, null, 8000); }
}

/* folders */
async function pickFolder(title, current) {
  const opts = [...LIB.folders].sort((a, b) => a.name.localeCompare(b.name, 'he'))
    .map(f => ({ label: f.name + (f.id === current ? ' ✓' : ''), value: f.id }));
  opts.push({ label: 'ללא תיקייה' + (current === '' ? ' ✓' : ''), value: '' });
  opts.push({ label: '+ תיקייה חדשה', value: '__new' });
  const v = await choose(title, opts);
  if (v === '__new') { const f = await newFolder(); return f ? f.id : null; }
  return v;
}
async function newFolder() {
  const name = await askName('שם התיקייה (למשל שם המטופל או כינוי)', '', 'צור');
  if (!name) return null;
  if (LIB.folders.some(f => f.name === name)) { toast('כבר יש תיקייה בשם הזה'); return LIB.folders.find(f => f.name === name); }
  const f = { id: uid(), name, color: LIB.folders.length % FOLDER_COLORS.length, created: Date.now() };
  LIB.folders.push(f); await saveLib(); renderHome(); return f;
}
$('#new-folder').onclick = () => newFolder();
$('#folder-more').onclick = async () => {
  const f = folderOf(folderView); if (!f) return;
  const v = await choose(f.name, [{ label: 'שינוי שם', value: 'rename' }, { label: 'מחיקת התיקייה', sub: 'ההקלטות שבה יישארו בספרייה, ללא תיקייה', value: 'del', danger: true }]);
  if (v === 'rename') { const n = await askName('שם חדש לתיקייה', f.name); if (n) { f.name = n; await saveLib(); renderHome(); } }
  if (v === 'del') { inFolder(f.id).forEach(i => i.folder = ''); LIB.folders = LIB.folders.filter(x => x !== f); folderView = null; await saveLib(); renderHome(); toast('התיקייה נמחקה. ההקלטות שבה נשארו בספרייה.'); }
};

/* one recording */
async function itemMenu(it) {
  const v = await choose(baseName(it.name), [
    { label: 'פתיחה', value: 'open', main: true },
    { label: 'שינוי שם', value: 'rename' },
    { label: 'העברה לתיקייה', sub: it.folder ? 'עכשיו ב: ' + folderName(it.folder) : 'עכשיו ללא תיקייה', value: 'move' },
    { label: 'שליחת ההקלטה המלאה', sub: 'דרייב, ווטסאפ…', value: 'share' },
    { label: 'שמירת עותק בטלפון', sub: 'בתיקייה Recordings/רגע אחד', value: 'export' },
    { label: 'מחיקה', value: 'del', danger: true },
  ]);
  if (v === 'open') openLib(it);
  if (v === 'rename') {
    const n = await askName('שם חדש להקלטה', baseName(it.name)); if (!n || n + extOf(it.name) === it.name) return;
    const old = it.name; it.name = n + extOf(old);
    await moveMarks(old + '|' + it.size, it.name, it.size, baseName(old), n);
    await saveLib(); renderHome(); toast('השם שונה');
  }
  if (v === 'move') { const f = await pickFolder('להעביר לתיקייה', it.folder || ''); if (f === null || f === undefined) return; it.folder = f; await saveLib(); renderHome(); toast(f ? 'הועבר ל' + folderName(f) : 'הועבר ל"ללא תיקייה"'); }
  if (v === 'share') { try { await N.libShare(it, mimeOf(it.name)); } catch (e) { toast('השליחה נכשלה: ' + (e.message || e), null, null, 6000); } }
  if (v === 'export') { busy(true, 'שומר עותק בטלפון…'); try { await N.libExport(it, mimeOf(it.name)); busy(false); toast('נשמר עותק בתיקייה Recordings/רגע אחד'); } catch (e) { busy(false); toast('השמירה נכשלה: ' + (e.message || e), null, null, 6000); } }
  if (v === 'del') {
    const ok = await choose('למחוק את "' + baseName(it.name) + '"?', [{ label: 'מחיקה סופית', value: true, danger: true }],
      'ההקלטה והרגעים שסימנת בה יימחקו מהאפליקציה, ואי אפשר יהיה לשחזר אותם.');
    if (ok) await removeItems([it]);
  }
}
async function removeItems(items) {
  try { await N.libDelete(items.map(i => i.file)); } catch (e) { toast('המחיקה נכשלה: ' + (e.message || e), null, null, 6000); return; }
  const ids = new Set(items.map(i => i.id));
  LIB.items = LIB.items.filter(i => !ids.has(i.id));
  for (const i of items) { try { await dbDel(i.name + '|' + i.size); } catch (e) { } }
  await saveLib(); renderHome(); toast(items.length === 1 ? 'ההקלטה נמחקה' : `${items.length} הקלטות נמחקו`);
}

/* ---------- importing ---------- */
$('#import-btn').onclick = async () => {
  const v = await choose('ייבוא הקלטה', [
    { label: 'מההקלטות בטלפון', sub: 'הרשמקול של הטלפון', value: 'phone', main: true },
    { label: 'מקובץ', sub: 'קבצים, הורדות, דרייב…', value: 'file' },
  ]);
  if (v === 'phone') openPhone();
  if (v === 'file') $('#importpick').click();
};
// the import options sheet: folder, and what happens to the recorder's copy
function importOptions(n, fromRecorder) {
  return new Promise(res => {
    $('#imp-title').textContent = n === 1 ? 'ייבוא הקלטה אחת' : `ייבוא ${n} הקלטות`;
    const sel = $('#imp-folder'); sel.innerHTML = '';
    const add = (v, t) => { const o = document.createElement('option'); o.value = v; o.textContent = t; sel.append(o); };
    add('', 'ללא תיקייה');
    [...LIB.folders].sort((a, b) => a.name.localeCompare(b.name, 'he')).forEach(f => add(f.id, f.name));
    add('__new', '+ תיקייה חדשה…');
    sel.value = folderView && folderOf(folderView) ? folderView : '';
    sel.onchange = async () => { if (sel.value !== '__new') return; const f = await newFolder(); if (f) { add(f.id, f.name); sel.value = f.id; } else sel.value = ''; };
    const ask = fromRecorder && settings.importMode === 'ask';
    $('#imp-mode-wrap').hidden = !ask;
    let mode = settings.importMode === 'copy' ? 'copy' : 'move';
    const paint = () => { $('#imp-move').classList.toggle('on', mode === 'move'); $('#imp-copy').classList.toggle('on', mode === 'copy');
      $('#imp-move').setAttribute('aria-checked', mode === 'move'); $('#imp-copy').setAttribute('aria-checked', mode === 'copy'); };
    $('#imp-move').onclick = () => { mode = 'move'; paint(); }; $('#imp-copy').onclick = () => { mode = 'copy'; paint(); }; paint();
    $('#imp-remember').checked = false;
    const done = v => { $('#import-sheet').hidden = true; res(v); };
    $('#imp-cancel').onclick = () => done(null);
    $('#imp-ok').onclick = () => {
      if (ask && $('#imp-remember').checked) { settings.importMode = mode; kvSet('settings', settings); }
      done({ folder: sel.value === '__new' ? '' : sel.value, mode: fromRecorder ? (ask ? mode : settings.importMode) : 'copy' });
    };
    $('#import-sheet').hidden = false;
  });
}
// from files picked in the system picker
$('#importpick').addEventListener('change', async e => {
  const fs = [...e.target.files]; e.target.value = ''; if (!fs.length) return;
  const o = await importOptions(fs.length, false); if (!o) return;
  let done = 0;
  for (const f of fs) {
    busy(true, fs.length > 1 ? `מייבא ${done + 1} מתוך ${fs.length}…` : 'מייבא את ההקלטה…');
    try { let d = 0; try { d = (await openAudio(f)).duration || 0; } catch (x) { }
      const info = await N.libWrite(f, f.name); addItem(info, { name: f.name, folder: o.folder, date: f.lastModified, dur: d }); done++; }
    catch (err) { toast(`"${f.name}" לא יובא: ` + (err.message || err), null, null, 6000); }
  }
  busy(false); await saveLib(); afterImport(done, o.folder);
});
function afterImport(n, folder) {
  if (!n) return;
  folderView = folder || (LIB.folders.length ? '' : null); if (folderView === '' && !LIB.folders.length) folderView = null;
  if (!$('#phone').hidden && history.state && history.state.d) history.replaceState(null, '');
  showView('home'); renderHome(); window.scrollTo(0, 0);
  toast(n === 1 ? 'ההקלטה נשמרה בספרייה' : `${n} הקלטות נשמרו בספרייה`);
}
// a file shared to the app from another app: kept in the library, then opened
async function receiveShared(r) {
  try {
    const info = await N.libImportCached(r);
    const it = addItem(info, { name: r.name, folder: '', date: Date.now() });
    await saveLib(); renderHome();
    closeEditor(); if (P) { audio.pause(); save(); }
    await openLib(it);
    toast('ההקלטה נשמרה בספרייה', 'לתיקייה', async () => { const f = await pickFolder('לאיזו תיקייה', ''); if (f) { it.folder = f; await saveLib(); renderHome(); toast('הועבר ל' + folderName(f)); } }, 7000);
  } catch (e) { toast('לא הצלחתי לשמור את ההקלטה ששותפה: ' + (e.message || e), null, null, 7000); }
}

/* ---------- the phone's recordings ---------- */
let showAll = false, phonePicked = new Map(), nativeItems = [];
function showView(v) { for (const id of ['home', 'player', 'phone']) $('#' + id).hidden = id !== v; }
function openPhone() { phonePicked.clear(); showView('phone'); pushNav(); window.scrollTo(0, 0); renderNative(); }
$('#phone-open').onclick = () => openPhone();
$('#phone-back').onclick = () => uiBack();
const inLib = it => LIB.items.some(i => i.name === it.name && i.size === it.size);
async function renderNative() {
  if (!N) return;
  const ul = $('#native-list'), msg = $('#native-msg');
  $('#phone-sub').textContent = libOK ? 'בחר הקלטות לייבוא' : 'לחיצה פותחת את ההקלטה';
  let items;
  try { items = await N.list(showAll); }
  catch (e) { ul.innerHTML = ''; msg.textContent = 'כדי להציג את ההקלטות צריך לאשר גישה לקבצי שמע. אפשר לאשר בהגדרות הטלפון ← אפליקציות ← רגע אחד ← הרשאות.'; return; }
  nativeItems = items;
  const saved = new Map((await dbAll()).map(p => [p.id, p]));
  ul.innerHTML = ''; msg.textContent = items.length ? '' : (showAll ? 'לא נמצאו קבצי שמע.' : 'לא נמצאו הקלטות בתיקיית Recordings.');
  $('#native-all').textContent = showAll ? 'הצג רק הקלטות' : 'הצג את כל קבצי השמע בטלפון';
  for (const it of items) {
    const li = document.createElement('li'); const p = saved.get(it.name + '|' + it.size); const have = libOK && inLib(it);
    li.innerHTML = '<div class="nt"><b></b><span></span></div>';
    li.querySelector('b').textContent = baseName(it.name);
    li.querySelector('span').textContent = `${dateText(it.date)} · ${timeText(it.date)} · ${fmt(it.duration)}`;
    if (have) { const b = document.createElement('span'); b.className = 'badge quiet'; b.textContent = 'בספרייה'; li.append(b); }
    else if (p && p.segs.length) { const b = document.createElement('span'); b.className = 'badge'; b.textContent = `${p.segs.length} רגעים`; li.append(b); }
    const k = String(it.id); li.dataset.id = k;
    if (libOK) { li.insertAdjacentHTML('afterbegin', '<span class="sel"></span>'); li.classList.toggle('picked', phonePicked.has(k)); }
    li.onclick = async () => {
      if (libOK) { if (phonePicked.has(k)) phonePicked.delete(k); else phonePicked.set(k, it); renderPhonePick(); return; }
      busy(true, 'פותח את ההקלטה…'); try { const f = await N.open(it); busy(false); libItem = null; loadFile(f); } catch (e) { busy(false); toast('לא הצלחתי לפתוח את ההקלטה: ' + (e && (e.message || e)), null, null, 9000); } };
    ul.append(li);
  }
  renderPhonePick();
}
function renderPhonePick() {
  $$('#native-list li').forEach(li => { const on = phonePicked.has(li.dataset.id); li.classList.toggle('picked', on); const s = li.querySelector('.sel'); if (s) s.textContent = on ? '✓' : ''; });
  const n = phonePicked.size; $('#phone-bar').hidden = !libOK || !n;
  $('#phone-go').textContent = n === 1 ? 'ייבוא הקלטה אחת' : `ייבוא ${n} הקלטות`;
}
$('#phone-go').onclick = async () => {
  const its = [...phonePicked.values()].sort((a, b) => a.date - b.date); if (!its.length) return;
  const o = await importOptions(its.length, true); if (!o) return;
  const done = [];
  for (let i = 0; i < its.length; i++) {
    busy(true, its.length > 1 ? `מייבא ${i + 1} מתוך ${its.length}…` : 'מייבא את ההקלטה…');
    try { const info = await N.libImportMedia(its[i]); addItem(info, { name: its[i].name, folder: o.folder, date: its[i].date, dur: its[i].duration }); done.push(its[i]); }
    catch (e) { toast(`"${its[i].name}" לא יובא: ` + (e.message || e), null, null, 6000); }
  }
  busy(false); await saveLib(); phonePicked.clear();
  afterImport(done.length, o.folder);
  if (o.mode === 'move' && done.length) {
    try { await N.trash(done.map(i => i.id)); } catch (e) { toast('ההקלטות יובאו, אבל לא הצלחתי להסיר אותן מהרשמקול: ' + (e.message || e), null, null, 8000); }
  }
};
$('#native-refresh').onclick = () => renderNative();
$('#native-all').onclick = () => { showAll = !showAll; renderNative(); };
document.addEventListener('visibilitychange', () => { if (!document.hidden && N && !$('#phone').hidden) renderNative(); });

/* ---------- joining recordings that continue each other ---------- */
let joinMode = false; const picked = new Map();
function renderJoinState() {
  $('#join-bar').hidden = !joinMode;
  const order = [...picked.values()].sort((x, y) => x.date - y.date);
  $$('#lib-list li').forEach(li => { const it = picked.get(li.dataset.id); li.classList.toggle('picked', !!it);
    const s = li.querySelector('.sel'); if (s) s.textContent = it ? order.indexOf(it) + 1 : ''; });
  $('#join-go').disabled = order.length < 2;
  $('#join-go').textContent = order.length < 2 ? 'בחר לפחות 2' : `חבר ${order.length} הקלטות`;
}
function setJoinMode(on) { joinMode = on; picked.clear(); renderHome(); }
$('#lib-join').onclick = () => setJoinMode(!joinMode);
$('#join-cancel').onclick = () => setJoinMode(false);
$('#join-go').onclick = async () => {
  const order = [...picked.values()].sort((x, y) => x.date - y.date); if (order.length < 2) return;
  busy(true, 'פותח את ההקלטות…');
  try { const fs = []; for (const it of order) fs.push(await N.libOpen(it)); busy(false); joinMode = false; picked.clear(); renderHome(); await joinAndOpen(fs, order); }
  catch (e) { busy(false); toast('לא הצלחתי לפתוח את ההקלטות: ' + (e && (e.message || e)), null, null, 7000); }
};
async function joinAndOpen(files, items) {
  const ext = extOf(files[0].name);
  const suggested = files.length === 2 ? `${baseName(files[0].name)} + ${baseName(files[1].name)}` : `${baseName(files[0].name)} + ${files.length - 1} המשכים`;
  const chosen = await askName(`שם לקובץ המחובר (${files.length} הקלטות)`, suggested, 'חבר');
  if (!chosen) return;
  busy(true, `מחבר ${files.length} הקלטות…`);
  try {
    const blob = await joinAudio(files);
    const name = chosen + ext;
    const file = new File([blob], name, { type: blob.type, lastModified: Date.now() });
    let it = null;
    if (N && libOK && items) { busy(true, 'שומר את הקובץ המחובר בספרייה…');
      const info = await N.libWrite(blob, name);
      it = addItem(info, { name, folder: items[0].folder, date: items[0].date }); await saveLib(); }
    busy(false);
    libItem = it; await loadFile(file);
    if (it) showJoined(file, items); else if (!N) showJoinedWeb(file);
  } catch (e) { busy(false); toast(e.message || 'החיבור נכשל', null, null, 7000); }
}
function showJoined(file, items) {
  $('#joined-text').textContent = `"${baseName(file.name)}" נשמר בספרייה, ומעכשיו עובדים איתו. מה לעשות עם ${items.length} ההקלטות המקוריות?`;
  $('#joined-trash').textContent = 'למחוק את המקוריות מהספרייה'; $('#joined-trash').hidden = false; $('#joined-download').hidden = true;
  $('#joined-keep').textContent = 'להשאיר גם אותן';
  $('#joined-trash').onclick = async () => { $('#joined-sheet').hidden = true; await removeItems(items); };
  $('#joined-keep').onclick = () => { $('#joined-sheet').hidden = true; };
  $('#joined-sheet').hidden = false;
}
function showJoinedWeb(file) {
  $('#joined-text').textContent = 'ההקלטות חוברו ונפתחו. אפשר לשמור את הקובץ המחובר, ואז לעבוד רק איתו. את המקוריים צריך למחוק ידנית.';
  $('#joined-trash').hidden = true; $('#joined-download').hidden = false;
  $('#joined-download').onclick = () => { $('#joined-sheet').hidden = true; downloadAll([{ blob: file, name: file.name }]); };
  $('#joined-keep').onclick = () => { $('#joined-sheet').hidden = true; };
  $('#joined-sheet').hidden = false;
}
$('#join-web').onclick = () => $('#joinpick').click();
$('#joinpick').addEventListener('change', e => {
  const fs = [...e.target.files].sort((x, y) => (x.lastModified - y.lastModified) || x.name.localeCompare(y.name)); e.target.value = '';
  if (fs.length < 2) return toast('בחר לפחות שתי הקלטות');
  joinAndOpen(fs);
});

$('#filepick').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; libItem = null; if (f) loadFile(f); });

async function loadFile(f) {
  joinMode = false; picked.clear(); $('#join-bar').hidden = true; $('#phone-bar').hidden = true;
  busy(true, 'פותח את ההקלטה…');
  try { src = await openAudio(f); }
  catch (err) { busy(false); toast(err.message || 'לא הצלחתי לפתוח את הקובץ', null, null, 5000); return; }
  if (url) URL.revokeObjectURL(url);
  url = URL.createObjectURL(f); audio.src = url;
  const id = f.name + '|' + f.size;
  P = (await dbGet(id)) || { id, fileName: f.name, title: f.name.replace(/\.[^.]+$/, ''), segs: [], pos: 0, created: Date.now() };
  P.duration = src.duration; P.updated = Date.now(); dbPut(P);
  openId = (P.segs.find(s => s.end == null) || {}).id || null;
  $('#title').value = P.title;
  audio.playbackRate = settings.speed;
  await new Promise(r => { if (audio.readyState >= 1) r(); else audio.addEventListener('loadedmetadata', r, { once: true }); setTimeout(r, 3000); });
  if (P.pos) audio.currentTime = Math.min(P.pos, dur() - 1);
  busy(false);
  if ($('#player').hidden) pushNav();
  showView('player'); window.scrollTo(0, 0);
  if (libItem && Math.abs((libItem.dur || 0) - src.duration) > 1) { libItem.dur = src.duration; saveLib(); }
  actMain = null; drawActivity();
  setupMediaSession(); renderAll();
  if (P.segs.length) toast(`ממשיכים מ-${fmt(P.pos)} · ${P.segs.length} קטעים שמורים`);
}
function leavePlayer() { $('#toast').hidden = true; audio.pause(); save(); closeEditor(); showView('home'); renderRecent(); renderHome(); if (libItem) scheduleBackup(3000); }
$('#back').onclick = () => uiBack();
/* back: the phone's back button walks back through the screens (player → folder → library) */
function pushNav() { try { history.pushState({ d: 1 }, ''); } catch (e) { } }
function uiBack() { if (history.state && history.state.d) history.back(); else navBack(); }
function navBack() {
  const open = $$('.sheet').find(s => !s.hidden);
  if (open && open.id !== 'name-sheet') { open.hidden = true; if (open.id === 'choose-sheet') open.click(); pushNav(); return; }
  if (!$('#player').hidden) return leavePlayer();
  if (!$('#phone').hidden) { showView('home'); renderHome(); return; }
  if (joinMode) { setJoinMode(false); return; }
  if (folderView !== null) { folderView = null; renderHome(); window.scrollTo(0, 0); }
}
window.addEventListener('popstate', navBack);
$('#title').oninput = e => { P.title = e.target.value; save(); };

/* ---------- transport ---------- */
const playBtn = $('#play');
playBtn.onclick = () => audio.paused ? audio.play() : audio.pause();
audio.onplay = audio.onpause = () => {
  const sym = audio.paused ? '▶' : '❚❚'; playBtn.textContent = sym;
  if (editId) $('#ed-play').textContent = audio.paused ? '▶' : '❚❚';
  if (audio.paused) save(); setMSState(); renderListState();
};
$$('[data-skip]').forEach(b => b.onclick = () => seek(now() + +b.dataset.skip));
function seek(t, keepPreview) { if (!keepPreview) previewEnd = null; audio.currentTime = clamp(t, 0, dur()); tick(); save(); }
$('#speed').onclick = () => { settings.speed = SPEEDS[(SPEEDS.indexOf(settings.speed) + 1) % SPEEDS.length];
  audio.playbackRate = settings.speed; kvSet('settings', settings); renderSpeed(); };
const renderSpeed = () => $('#speed').innerHTML = `מהירות <bdi dir="ltr">${settings.speed}×</bdi>`;

function jumpSeg(dir) {
  if (!P.segs.length) return toast('עוד אין קטעים');
  const t = now(); let target;
  if (dir > 0) target = P.segs.find(s => s.start > t + 0.5);
  else { const c = curSeg(); target = (c && t - c.start > 2) ? c : [...P.segs].reverse().find(s => s.start < t - 0.5 && s !== c); }
  if (!target) return toast(dir > 0 ? 'זה הקטע האחרון' : 'זה הקטע הראשון');
  seek(target.start); if (audio.paused) audio.play();
}
$('#prev-seg').onclick = () => jumpSeg(-1);
$('#next-seg').onclick = () => jumpSeg(1);

// timeline: tap a segment to jump to it, elsewhere to seek; drag to scrub
const tl = $('#timeline');
function tlTime(e) { const r = tl.getBoundingClientRect(); return clamp((e.clientX - r.left) / r.width, 0, 1) * dur(); }
tl.addEventListener('pointerdown', e => {
  tl.setPointerCapture(e.pointerId); const t0 = tlTime(e); let moved = false;
  const mv = ev => { moved = true; seek(tlTime(ev)); };
  tl.addEventListener('pointermove', mv);
  tl.addEventListener('pointerup', ev => { tl.removeEventListener('pointermove', mv);
    if (!moved) { const s = P.segs.find(x => t0 >= x.start && t0 <= segEnd(x)); seek(s ? s.start : t0); } }, { once: true });
});

async function drawActivity() {
  const cv = $('#tl-act'); const r = cv.getBoundingClientRect(); if (!r.width || !src || !src.activity) return;
  const dpr = devicePixelRatio || 1; cv.width = r.width * dpr; cv.height = r.height * dpr;
  const n = Math.floor(r.width / 3);
  if (!actMain || actMain.length !== n) {
    const mine = src; actMain = new Float32Array(n);
    loudness(0, dur(), n, part => { if (src === mine) { actMain = part; paintActivity(); } })
      .then(v => { if (src === mine) { actMain = v; paintActivity(); } });
  }
  paintActivity();
}
function paintActivity() {
  const cv = $('#tl-act'); const r = cv.getBoundingClientRect(); if (!r.width || !actMain) return;
  const dpr = devicePixelRatio || 1; const n = actMain.length;
  if (cv.width !== Math.round(r.width * dpr)) { cv.width = r.width * dpr; cv.height = r.height * dpr; }
  const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, r.width, r.height); const bw = r.width / n;
  const cs = getComputedStyle(cv); g.fillStyle = cs.getPropertyValue('--bar').trim() || '#889';
  g.globalAlpha = +(cs.getPropertyValue('--bar-a').trim() || 0.35);
  for (let k = 0; k < n; k++) { const h = 3 + actMain[k] * (r.height - 10); g.fillRect(k * bw, (r.height - h) / 2, Math.max(1, bw - 1), h); }
}
window.addEventListener('resize', () => { paintActivity(); if (editId) drawZoom(); });

function tick() {
  if (!P) return;
  const t = now(), d = dur() || 1;
  $('#t-cur').textContent = fmt(t); $('#t-dur').textContent = fmt(d);
  const pct = (t / d * 100) + '%';
  $('#tl-fill').style.width = pct; $('#tl-head').style.left = `calc(${pct} - 1px)`;
  if (previewEnd != null && t >= previewEnd) { audio.pause(); previewEnd = null; }
  if (openId) { renderTimelineSegs(); const s = P.segs.find(x => x.id === openId); const tm = s && document.querySelector(`.ch[data-id="${s.id}"] .tm`); if (tm) tm.innerHTML = timesHtml(s); }
  const c = curSeg(); const cid = c ? c.id : null;
  if (cid !== lastCur) { lastCur = cid; renderListState(); }
  if (editId) { $('#ed-dur').textContent = edDurText(); drawZoom(); }
}
audio.ontimeupdate = tick;
(function raf() { if (!audio.paused) tick(); requestAnimationFrame(raf); })();
setInterval(() => { if (!audio.paused) save(); }, 5000);

/* ---------- marking ---------- */
const sortSegs = () => P.segs.sort((a, b) => a.start - b.start);
function toggleMark() {
  if (!P) return; const t = now();
  if (!openId) {
    const s = { id: uid(), name: '', start: Math.max(0, t - settings.preroll), end: null };
    P.segs.push(s); openId = s.id; sortSegs(); vibrate(20); toast(`התחלה סומנה ב-${fmt(s.start)}`);
  } else {
    const s = P.segs.find(x => x.id === openId);
    s.end = Math.max(t, s.start + 1); openId = null; vibrate([20, 60, 20]);
    toast(`קטע ${segIndex(s) + 1} נשמר · ${fmt(s.end - s.start)}`, 'תן שם', () => openEditor(s.id, true));
  }
  save(); renderAll();
}
function grab(sec) {
  if (!P) return; const t = now();
  const s = { id: uid(), name: '', start: Math.max(0, t - sec), end: Math.max(t, 1) };
  P.segs.push(s); sortSegs(); save(); renderAll(); vibrate([20, 60, 20]);
  toast(`נתפסו ${sec} השניות האחרונות`, 'תן שם', () => openEditor(s.id, true));
}
$('#mark').onclick = toggleMark;
function cancelMark() { // changed my mind: drop the open segment
  const s = P && P.segs.find(x => x.id === openId); if (!s) return;
  const idx = P.segs.indexOf(s); P.segs.splice(idx, 1); openId = null; save(); renderAll();
  toast('הסימון בוטל', 'החזר', () => { P.segs.splice(idx, 0, s); openId = s.id; save(); renderAll(); });
}
$('#cancel-mark').onclick = cancelMark;
$$('[data-grab]').forEach(b => b.onclick = () => grab(+b.dataset.grab));

/* ---------- rendering ---------- */
function renderAll() { renderTimelineSegs(); renderChips(); renderList(); renderMarkBtn(); renderSpeed(); tick(); renderExport(); }
function renderMarkBtn() {
  const open = !!openId; $('#mark').classList.toggle('open', open);
  $('#mark-main').textContent = open ? 'סמן סוף' : 'סמן התחלה';
  $('#cancel-mark').hidden = !open; document.querySelector('.grab-row').hidden = open;
  $('#mark-sub').textContent = open ? 'הקטע פתוח — לחץ כשהוא נגמר' : (settings.preroll ? `חוזר אוטומטית ${settings.preroll} שניות אחורה` : 'מהנקודה הנוכחית');
}
function renderTimelineSegs() {
  const box = $('#tl-segs'); box.innerHTML = ''; const d = dur() || 1; const W = tl.clientWidth || 300;
  P.segs.forEach((s, i) => {
    const left = s.start / d * 100, width = Math.max(0.5, (segEnd(s) - s.start) / d * 100);
    const el = document.createElement('div'); el.className = 'tl-seg';
    el.style.cssText = `left:${left}%;width:${width}%;color:${colorOf(i)};border-color:${colorOf(i)}`;
    box.append(el);
    const lb = document.createElement('div'); lb.className = 'tl-seg lbl'; lb.style.cssText = `left:${left}%;width:${width}%;--sc:${colorOf(i)}`;
    const prev = P.segs[i - 1]; const gapPx = prev ? (s.start - prev.start) / d * W : 99;
    if (gapPx > 16) { const n = document.createElement('i'); n.textContent = i + 1; lb.append(n); }
    box.append(lb);
  });
}
function renderChips() {
  const box = $('#chips'); box.innerHTML = ''; box.hidden = !P.segs.length;
  // left to right, like the recording itself
  P.segs.map((s, i) => [s, i]).sort((x, y) => x[0].start - y[0].start).forEach(([s, i]) => {
    const c = document.createElement('button'); c.className = 'c'; c.dataset.id = s.id; c.style.setProperty('--c', colorOf(i));
    c.innerHTML = `<b>${i + 1}</b><span></span>`; c.querySelector('span').textContent = s.name || fmt(s.start);
    c.onclick = () => { seek(s.start); if (audio.paused) audio.play(); };
    box.append(c);
  });
  renderListState();
}
const timesHtml = s => `${fmt(s.start)}<br><span style="opacity:.75">${s.end == null ? 'פתוח · ' + fmt(now() - s.start) : fmt(s.end - s.start)}</span>`;
function renderList() {
  const ul = $('#segs'); ul.innerHTML = '';
  $('#segs-empty').hidden = !!P.segs.length;
  $('#seg-count').textContent = P.segs.length ? `${P.segs.length}` : '';
  P.segs.forEach((s, i) => {
    const li = document.createElement('li'); li.className = 'ch' + (s.end == null ? ' open' : ''); li.dataset.id = s.id;
    li.style.setProperty('--c', colorOf(i));
    li.innerHTML = `<span class="n">${i + 1}</span><span class="eq">♪</span><span class="nm"></span><span class="tm" dir="ltr"></span><button class="ed" aria-label="כוונן קטע">✎</button>`;
    const nm = li.querySelector('.nm'); nm.textContent = s.name || 'ללא שם'; nm.classList.toggle('empty', !s.name);
    li.querySelector('.tm').innerHTML = timesHtml(s);
    li.onclick = e => { if (e.target.closest('.ed')) return; seek(s.start); previewEnd = null; if (audio.paused) audio.play(); };
    li.querySelector('.ed').onclick = () => openEditor(s.id);
    ul.append(li);
  });
  renderListState();
}
function renderListState() {
  if (!P) return; const c = curSeg(); const cid = c && c.id;
  $$('.ch').forEach(li => { li.classList.toggle('cur', li.dataset.id === cid); li.classList.toggle('playing', !audio.paused); });
  $$('.chips .c').forEach(ch => { const on = ch.dataset.id === cid; ch.classList.toggle('cur', on);
    if (on && !ch._seen) ch.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' }); ch._seen = on; });
}
function renderExport() {
  const closed = P.segs.filter(s => s.end != null).length; $('#export').disabled = !closed;
  $('#export').textContent = closed ? `שלח ${closed === 1 ? 'את הקטע' : `את כל ${closed} הקטעים`}` : 'שלח את הקטעים';
}

/* ---------- zoom editor ---------- */
const zoomEl = $('#zoom'); let zwin = [0, 1], zact = null;
function editSeg() { return P.segs.find(s => s.id === editId); }
function edDurText() { const s = editSeg(); return s ? 'אורך ' + fmt(segEnd(s) - s.start) : ''; }
function openEditor(id, focusName) {
  editId = id; const s = editSeg(); if (!s) return;
  if (s.end == null) { s.end = Math.max(now(), s.start + 1); if (openId === s.id) openId = null; save(); renderAll(); }
  const i = segIndex(s); $('#editor').style.setProperty('--c', colorOf(i));
  $('#ed-num').textContent = i + 1; $('#ed-name').value = s.name;
  setWindow(); $('#toast').hidden = true; $('#editor').hidden = false; requestAnimationFrame(() => { drawZoom(true); if (focusName) $('#ed-name').focus(); });
  $('#ed-play').textContent = audio.paused ? '▶' : '❚❚';
}
function closeEditor() { if (!editId) return; editId = null; $('#editor').hidden = true; renderAll(); }
function setWindow() {
  const s = editSeg(); const len = s.end - s.start; const pad = Math.max(8, len * 0.35);
  zwin = [Math.max(0, s.start - pad), Math.min(dur(), s.end + pad)]; zact = null;
}
async function drawZoom(refetch) {
  const s = editSeg(); if (!s) return;
  const cv = $('#zoom-c'); const r = zoomEl.getBoundingClientRect(); if (!r.width) return;
  const dpr = devicePixelRatio || 1; if (cv.width !== Math.round(r.width * dpr)) { cv.width = r.width * dpr; cv.height = r.height * dpr; zact = null; }
  const n = Math.floor(r.width / 4);
  if (!zact || refetch) { const w = zwin.slice(); zact = zact || null; const v = await loudness(w[0], w[1], n);
    if (w[0] === zwin[0] && w[1] === zwin[1]) zact = v; }
  const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, r.width, r.height);
  const [a, b] = zwin; const X = t => (t - a) / (b - a) * r.width; const col = colorOf(segIndex(s));
  const xs = X(s.start), xe = X(s.end);
  g.fillStyle = col; g.globalAlpha = 0.14; g.fillRect(xs, 0, xe - xs, r.height); g.globalAlpha = 1;
  const mut = getComputedStyle(document.body).getPropertyValue('--mut').trim();
  if (zact) for (let k = 0; k < n; k++) { const x = k * 4; const inside = x + 2 >= xs && x + 2 <= xe;
    const h = 4 + zact[k] * (r.height - 34); g.fillStyle = inside ? col : mut; g.globalAlpha = inside ? 0.9 : 0.35;
    g.fillRect(x, (r.height - h) / 2, 3, h); }
  g.globalAlpha = 1;
  // handles
  for (const [x, lab] of [[xs, '◀'], [xe, '▶']]) {
    g.fillStyle = col; g.fillRect(x - 1.5, 0, 3, r.height);
    g.beginPath(); g.roundRect ? g.roundRect(x - 13, r.height / 2 - 20, 26, 40, 8) : g.rect(x - 13, r.height / 2 - 20, 26, 40); g.fill();
    g.fillStyle = '#fff'; g.font = '12px system-ui'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('⋮', x, r.height / 2);
  }
  // playhead
  const t = now(); if (t >= a && t <= b) { g.fillStyle = '#1e2b4d'; g.fillRect(X(t) - 1, 0, 2, r.height); }
  // time ticks
  g.fillStyle = mut; g.font = '11px system-ui'; g.textBaseline = 'bottom'; g.textAlign = 'left'; g.fillText(fmt(a), 4, r.height - 2);
  g.textAlign = 'right'; g.fillText(fmt(b), r.width - 4, r.height - 2);
  $('#ed-start').textContent = fmtF(s.start); $('#ed-end').textContent = fmtF(s.end); $('#ed-dur').textContent = edDurText();
}
zoomEl.addEventListener('pointerdown', e => {
  const s = editSeg(); if (!s) return; zoomEl.setPointerCapture(e.pointerId);
  const r = zoomEl.getBoundingClientRect(); const T = x => zwin[0] + clamp((x - r.left) / r.width, 0, 1) * (zwin[1] - zwin[0]);
  const X = t => r.left + (t - zwin[0]) / (zwin[1] - zwin[0]) * r.width;
  const ds = Math.abs(e.clientX - X(s.start)), de = Math.abs(e.clientX - X(s.end));
  const which = Math.min(ds, de) < 28 ? (ds <= de ? 'start' : 'end') : null;
  if (!which) { seek(T(e.clientX)); drawZoom(); return; }
  const mv = ev => { const t = T(ev.clientX);
    if (which === 'start') s.start = clamp(t, 0, s.end - 0.5); else s.end = clamp(t, s.start + 0.5, dur());
    drawZoom(); };
  zoomEl.addEventListener('pointermove', mv);
  zoomEl.addEventListener('pointerup', () => { zoomEl.removeEventListener('pointermove', mv); sortSegs(); save();
    // re-centre the window if an edge got close to the border
    const len = zwin[1] - zwin[0]; if (s.start < zwin[0] + len * 0.05 || s.end > zwin[1] - len * 0.05) setWindow();
    seek(which === 'start' ? s.start : Math.max(s.start, s.end - 3)); drawZoom(true); }, { once: true });
});
$$('[data-n]').forEach(b => b.onclick = () => { const s = editSeg(); const [k, v] = b.dataset.n.split(',');
  s[k] = k === 'start' ? clamp(s.start + +v, 0, s.end - 0.5) : clamp(s.end + +v, s.start + 0.5, dur());
  sortSegs(); save(); seek(k === 'start' ? s.start : Math.max(s.start, s.end - 3)); drawZoom(); });
$$('[data-h]').forEach(b => b.onclick = () => { const s = editSeg(); const t = now();
  if (b.dataset.h === 'start') s.start = clamp(t, 0, s.end - 0.5); else s.end = clamp(t, s.start + 0.5, dur());
  sortSegs(); save(); setWindow(); drawZoom(true); });
$('#ed-play').onclick = () => { const s = editSeg();
  if (!audio.paused) return audio.pause();
  const t = now(); seek(t >= s.start && t < s.end - 0.3 ? t : s.start); previewEnd = s.end; audio.play(); };
$('#ed-name').oninput = e => { const s = editSeg(); s.name = e.target.value; save(); };
$('#ed-name').onkeydown = e => { if (e.key === 'Enter') e.target.blur(); };
$('#ed-close').onclick = closeEditor;
$('#editor').onclick = e => { if (e.target.id === 'editor') closeEditor(); };
$('#ed-share').onclick = () => exportSegs([editSeg()]);
$('#ed-del').onclick = () => { const s = editSeg(); const idx = segIndex(s); P.segs.splice(idx, 1); save(); closeEditor();
  toast('הקטע נמחק', 'בטל', () => { P.segs.splice(idx, 0, s); save(); renderAll(); }); };

/* ---------- export ---------- */
const clean = s => s.replace(/[\\/:*?"<>|\n\r\t]+/g, ' ').replace(/\s+/g, ' ').trim();
function fileName(s, i) {
  const seg = clean(s.name) || `קטע ${i + 1}`;
  if (settings.naming === 'seg') return `${seg}.${src.ext}`;
  return `${clean(P.title) || 'הקלטה'} - ${String(i + 1).padStart(2, '0')} - ${seg}.${src.ext}`;
}
const shareTypes = () => src.kind === 'm4a' ? ['audio/mp4', 'audio/x-m4a', 'audio/m4a', 'audio/aac'] : [src.mime];
async function exportSegs(list) {
  list = (list || P.segs).filter(s => s && s.end != null); if (!list.length) return;
  busy(true, list.length > 1 ? `גוזר ${list.length} קטעים…` : 'גוזר…');
  const files = [];
  try { for (const s of list) files.push({ blob: await src.cut(s.start, s.end), name: fileName(s, segIndex(s)) }); }
  catch (e) { busy(false); toast('הגזירה נכשלה: ' + (e.message || e), null, null, 5000); return; }
  busy(false);
  if (N) { try { await N.share(files, src.kind === 'm4a' ? 'audio/mp4' : src.mime, P.title); } catch (e) { toast('השליחה נכשלה'); } return; }
  const mobile = matchMedia('(pointer: coarse)').matches; // on a computer, save to Downloads instead of the share dialog
  if (mobile && navigator.canShare) for (const type of shareTypes()) {
    const fs = files.map(f => new File([f.blob], f.name, { type }));
    if (navigator.canShare({ files: fs })) {
      try { await navigator.share({ files: fs, title: P.title }); toast('נשלח ✓'); }
      catch (e) { if (e.name !== 'AbortError') downloadAll(files); }
      return;
    }
  }
  downloadAll(files);
}
function downloadAll(files) {
  files.forEach((f, k) => setTimeout(() => {
    const a = document.createElement('a'); a.href = URL.createObjectURL(f.blob); a.download = f.name;
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }, k * 400));
  toast(files.length > 1 ? `${files.length} קבצים נשמרו להורדות` : 'הקובץ נשמר להורדות');
}
$('#export').onclick = () => exportSegs();

/* ---------- media session: mark from earbuds / lock screen ---------- */
function setupMediaSession() {
  if (!('mediaSession' in navigator)) return; const ms = navigator.mediaSession;
  ms.metadata = new MediaMetadata({ title: P.title, artist: 'סניפ', artwork: [{ src: 'icon-512.png', sizes: '512x512', type: 'image/png' }] });
  const h = (a, f) => { try { ms.setActionHandler(a, f); } catch (e) { } };
  h('play', () => audio.play()); h('pause', () => audio.pause());
  h('seekbackward', d => seek(now() - ((d && d.seekOffset) || 10)));
  h('seekforward', d => seek(now() + ((d && d.seekOffset) || 10)));
  h('seekto', d => seek(d.seekTime));
  h('nexttrack', () => toggleMark()); h('previoustrack', () => grab(30));
}
function setMSState() { if (!('mediaSession' in navigator) || !dur()) return;
  try { navigator.mediaSession.setPositionState({ duration: dur(), playbackRate: audio.playbackRate, position: clamp(now(), 0, dur()) }); } catch (e) { } }

/* ---------- keyboard (iPad / computer) ---------- */
document.addEventListener('keydown', e => {
  if ($('#player').hidden || e.target.matches('input,select')) return;
  if (e.code === 'Space') { e.preventDefault(); playBtn.click(); }
  else if (e.key === 'm' || e.key === 'M' || e.key === 'צ') toggleMark();
  else if (e.key === 'ArrowLeft') seek(now() - 10);
  else if (e.key === 'ArrowRight') seek(now() + 10);
  else if (e.key === 'ArrowUp') jumpSeg(-1);
  else if (e.key === 'ArrowDown') jumpSeg(1);
  else if (e.key === 'Escape') { if (editId) closeEditor(); else cancelMark(); }
});

/* ---------- settings ---------- */
fetch('version.json', { cache: 'no-store' }).then(r => r.json()).then(v => { $('#ver').textContent = 'גרסת ממשק ' + v.v; }).catch(() => { });
$('#settings-btn').onclick = () => { $('#preroll').value = settings.preroll; $('#naming').value = settings.naming; $('#impdef').value = settings.importMode; $('#impdef-row').hidden = !libOK; renderBackup(); $('#sheet').hidden = false; };
$('#impdef').onchange = e => { settings.importMode = e.target.value; kvSet('settings', settings); };
$('#sheet-close').onclick = () => $('#sheet').hidden = true;
$('#sheet').onclick = e => { if (e.target.id === 'sheet') $('#sheet').hidden = true; };
$('#preroll').onchange = e => { settings.preroll = +e.target.value; kvSet('settings', settings); renderMarkBtn(); };
$('#naming').onchange = e => { settings.naming = e.target.value; kvSet('settings', settings); };
window.addEventListener('pagehide', () => { if (P) { P.pos = now(); P.updated = Date.now(); dbPut(P); } });

/* ---------- boot ---------- */
(async () => {
  try { settings = Object.assign(settings, (await kvGet('settings')) || {}); } catch (e) { }
  renderRecent();
  try { navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch (e) { }
  if (NATIVE) {
    document.body.classList.add('native'); $('#web-home').hidden = true;
    try {
      N = await import('./native.js');
      N.onChanged && N.onChanged(() => { if (!$('#phone').hidden) renderNative(); });
      libOK = await N.libSupported();
      if (libOK) {
        LIB = Object.assign({ v: 1, folders: [], items: [] }, (await N.libIndex()) || {});
        BK = await N.backupInfo();
        $('#lib').hidden = false; renderHome();
        checkAppUpdate(); firstRun();
        N.onSharedRaw(r => receiveShared(r));
        const r = await N.pendingRaw(); if (r) receiveShared(r);
      } else {
        // the installed APK is older than this screen: recordings open straight from the phone, as before
        showUpdate(null); $('#phone-open').hidden = false;
        N.onShared(f => { closeEditor(); if (P) { audio.pause(); save(); } libItem = null; loadFile(f); });
        const f = await N.pending(); if (f) loadFile(f);
      }
    } catch (e) { toast('שגיאה בחיבור לטלפון: ' + (e.message || e), null, null, 6000); }
  } else if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) navigator.serviceWorker.register('sw.js');
  // opened from the share menu of another app
  if (location.search.includes('shared=1')) {
    history.replaceState(null, '', location.pathname);
    try {
      const c = await caches.open('snipshare'); const r = await c.match('shared-file');
      if (r) { const blob = await r.blob(); await c.delete('shared-file'); await caches.delete('snipshare');
        const name = decodeURIComponent(r.headers.get('x-name') || 'הקלטה.m4a');
        loadFile(new File([blob], name, { type: blob.type, lastModified: Date.now() })); }
    } catch (e) { toast('לא הצלחתי לפתוח את הקובץ ששותף'); }
  }
})();
