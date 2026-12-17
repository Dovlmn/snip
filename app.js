import { openAudio, joinAudio } from './cutter.js';

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const audio = $('#audio');
const COLORS = ['#2563eb', '#f4512c', '#f59e0b', '#14b8a6', '#a855f7', '#ec4899', '#22c55e', '#0ea5e9'];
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
let settings = { preroll: 3, naming: 'full', speed: 1 };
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

function save() { clearTimeout(saveT); saveT = setTimeout(() => { if (P) { P.pos = now(); P.updated = Date.now(); dbPut(P); } }, 400); }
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

/* ---------- home ---------- */
async function renderRecent() {
  if (NATIVE) { $('#recent-wrap').hidden = true; return; } // the phone list shows saved marks instead
  const all = (await dbAll()).sort((a, b) => b.updated - a.updated);
  $('#recent-wrap').hidden = !all.length;
  const ul = $('#recent'); ul.innerHTML = '';
  for (const p of all) {
    const li = document.createElement('li');
    li.innerHTML = `<div class="rt"><b></b><span></span></div><button aria-label="מחק">🗑</button>`;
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
/* ---------- joining recordings that continue each other ---------- */
const baseName = n => n.replace(/\.[^.]+$/, '');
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
async function joinAndOpen(files, items) {
  const ext = (files[0].name.match(/\.[^.]+$/) || ['.m4a'])[0];
  const suggested = files.length === 2 ? `${baseName(files[0].name)} + ${baseName(files[1].name)}` : `${baseName(files[0].name)} + ${files.length - 1} המשכים`;
  const chosen = await askName(`שם לקובץ המחובר (${files.length} הקלטות)`, suggested, 'חבר');
  if (!chosen) return;
  busy(true, `מחבר ${files.length} הקלטות…`);
  try {
    const blob = await joinAudio(files);
    const name = chosen + ext;
    const file = new File([blob], name, { type: blob.type, lastModified: Date.now() });
    let saved = false;
    if (N && items) { busy(true, 'שומר את הקובץ המחובר בטלפון…');
      try { await N.saveJoined(blob, name, blob.type || 'audio/mp4', items[0].id); saved = true; }
      catch (e) { toast('הקובץ חובר ונפתח, אבל לא נשמר בטלפון. כדי לשמור צריך את גרסת ה-APK החדשה.', null, null, 8000); } }
    busy(false);
    await loadFile(file);
    if (saved || !N) showJoined(file, saved, items);
  } catch (e) { busy(false); toast(e.message || 'החיבור נכשל', null, null, 7000); }
}
function showJoined(file, saved, items) {
  const n = items ? items.length : 2;
  $('#joined-text').textContent = saved
    ? `"${baseName(file.name)}" נשמר בטלפון, באותה תיקייה של ההקלטות. מעכשיו עובדים איתו. מה לעשות עם ${n} הקבצים המקוריים? אם תעביר אותם לסל, אנדרואיד יבקש אישור, ואפשר לשחזר אותם משם 30 יום.`
    : `ההקלטות חוברו ונפתחו. אפשר לשמור את הקובץ המחובר, ואז לעבוד רק איתו. את המקוריים צריך למחוק ידנית.`;
  $('#joined-trash').hidden = !saved; $('#joined-download').hidden = saved;
  $('#joined-trash').onclick = async () => { $('#joined-sheet').hidden = true;
    try { await N.trash(items.map(i => i.id)); } catch (e) { toast('לא הצלחתי להעביר לסל: ' + (e.message || e), null, null, 7000); } };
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

/* ---------- phone recordings (Android app) ---------- */
let joinMode = false; const picked = new Map(); let nativeItems = [];
function renderJoinState() {
  $('#join-bar').hidden = !joinMode; $('#join-hint').hidden = !joinMode;
  $('#native-join').textContent = joinMode ? 'ביטול חיבור' : 'חבר הקלטות';
  const order = [...picked.values()].sort((x, y) => x.date - y.date);
  $$('#native-list li').forEach(li => { const it = picked.get(li.dataset.id); li.classList.toggle('picked', !!it);
    const s = li.querySelector('.sel'); if (s) s.textContent = it ? order.indexOf(it) + 1 : ''; });
  $('#join-go').disabled = order.length < 2;
  $('#join-go').textContent = order.length < 2 ? 'בחר לפחות 2' : `חבר ${order.length} הקלטות ופתח`;
}
function setJoinMode(on) { joinMode = on; picked.clear(); renderNative(); }
$('#native-join').onclick = () => setJoinMode(!joinMode);
$('#join-cancel').onclick = () => setJoinMode(false);
$('#join-go').onclick = async () => {
  const order = [...picked.values()].sort((x, y) => x.date - y.date); if (order.length < 2) return;
  busy(true, 'פותח את ההקלטות…');
  try { const fs = []; for (const it of order) fs.push(await N.open(it)); busy(false); joinMode = false; picked.clear(); renderJoinState(); await joinAndOpen(fs, order); }
  catch (e) { busy(false); toast('לא הצלחתי לפתוח את ההקלטות: ' + (e && (e.message || e)), null, null, 7000); }
};
let showAll = false;
function itemMenu(it, li) {
  $('#item-title').textContent = baseName(it.name); $('#item-sheet').hidden = false;
  const close = () => $('#item-sheet').hidden = true;
  $('#item-close').onclick = close;
  $('#item-open').onclick = () => { close(); li.click(); };
  $('#item-rename').onclick = async () => { close();
    const ext = (it.name.match(/\.[^.]+$/) || [''])[0];
    const v = await askName('שם חדש להקלטה', baseName(it.name)); if (!v || v + ext === it.name) return;
    try {
      await N.rename(it.id, v + ext);
      await moveMarks(it.name + '|' + it.size, v + ext, it.size, baseName(it.name), v);
      toast('השם שונה'); renderNative();
    } catch (e) { toast((e && (e.message || '')).includes('cancelled') ? 'שינוי השם בוטל' : 'לא הצלחתי לשנות את השם: ' + (e.message || e), null, null, 7000); }
  };
  $('#item-trash').onclick = async () => { close();
    try { await N.trash([it.id]); } catch (e) { toast('לא הצלחתי למחוק: ' + (e.message || e), null, null, 7000); } };
}
// marks are kept per file name, so they move with a renamed file
async function moveMarks(oldId, newName, size, oldBase, newBase) {
  const p = await dbGet(oldId); if (!p) return;
  await dbDel(oldId);
  p.id = newName + '|' + size; p.fileName = newName; if (p.title === oldBase) p.title = newBase;
  await dbPut(p);
}
$('#item-sheet').onclick = e => { if (e.target.id === 'item-sheet') $('#item-sheet').hidden = true; };

async function renderNative() {
  if (!N) return;
  const ul = $('#native-list'), msg = $('#native-msg');
  let items;
  try { items = await N.list(showAll); }
  catch (e) { ul.innerHTML = ''; msg.textContent = 'כדי להציג את ההקלטות צריך לאשר גישה לקבצי שמע. אפשר לאשר בהגדרות הטלפון ← אפליקציות ← סניפ ← הרשאות.'; return; }
  const saved = new Map((await dbAll()).map(p => [p.id, p]));
  ul.innerHTML = ''; msg.textContent = items.length ? '' : (showAll ? 'לא נמצאו קבצי שמע.' : 'לא נמצאו הקלטות בתיקיית Recordings.');
  $('#native-all').textContent = showAll ? 'הצג רק הקלטות' : 'הצג את כל קבצי השמע בטלפון';
  for (const it of items) {
    const li = document.createElement('li'); const p = saved.get(it.name + '|' + it.size);
    li.innerHTML = '<div class="nt"><b></b><span></span></div>';
    li.querySelector('b').textContent = it.name.replace(/\.[^.]+$/, '');
    li.querySelector('span').textContent = `${new Date(it.date).toLocaleDateString('he-IL')} · ${new Date(it.date).toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' })} · ${fmt(it.duration)}`;
    if (p && p.segs.length) { const b = document.createElement('span'); b.className = 'badge'; b.textContent = `${p.segs.length} קטעים`; li.append(b); }
    li.dataset.id = String(it.id);
    if (!joinMode) { const mb = document.createElement('button'); mb.className = 'more'; mb.textContent = '⋯'; mb.setAttribute('aria-label', 'פעולות');
      mb.onclick = ev => { ev.stopPropagation(); itemMenu(it, li); }; li.append(mb); }
    if (joinMode) li.insertAdjacentHTML('afterbegin', '<span class="sel"></span>');
    li.onclick = async () => {
      if (joinMode) { const k = String(it.id); if (picked.has(k)) picked.delete(k); else picked.set(k, it); renderJoinState(); return; }
      busy(true, 'פותח את ההקלטה…'); try { const f = await N.open(it); busy(false); loadFile(f); } catch (e) { busy(false); toast('לא הצלחתי לפתוח את ההקלטה: ' + (e && (e.message || e.errorMessage || e)), null, null, 9000); } };
    ul.append(li);
  }
  renderJoinState();
}
$('#native-refresh').onclick = () => renderNative();
$('#native-all').onclick = () => { showAll = !showAll; renderNative(); };
document.addEventListener('visibilitychange', () => { if (!document.hidden && N && !$('#home').hidden) renderNative(); });

$('#filepick').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; if (f) loadFile(f); });

async function loadFile(f) {
  joinMode = false; picked.clear(); $('#join-bar').hidden = true;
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
  $('#home').hidden = true; $('#player').hidden = false;
  actMain = null; drawActivity();
  setupMediaSession(); renderAll();
  if (P.segs.length) toast(`ממשיכים מ-${fmt(P.pos)} · ${P.segs.length} קטעים שמורים`);
}
$('#back').onclick = () => { $('#toast').hidden = true; audio.pause(); save(); closeEditor(); $('#player').hidden = true; $('#home').hidden = false; renderRecent(); renderNative(); };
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
  g.fillStyle = getComputedStyle(document.body).getPropertyValue('--mut').trim() || '#889';
  g.globalAlpha = 0.35;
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
    el.style.cssText = `left:${left}%;width:${width}%;background:${colorOf(i)};border-color:${colorOf(i)}`;
    box.append(el);
    const lb = document.createElement('div'); lb.className = 'tl-seg lbl'; lb.style.cssText = `left:${left}%;width:${width}%;--sc:${colorOf(i)}`;
    const prev = P.segs[i - 1]; const gapPx = prev ? (s.start - prev.start) / d * W : 99;
    if (gapPx > 16) { const n = document.createElement('i'); n.textContent = i + 1; lb.append(n); }
    box.append(lb);
  });
}
function renderChips() {
  const box = $('#chips'); box.innerHTML = ''; box.hidden = !P.segs.length;
  P.segs.forEach((s, i) => {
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
$('#settings-btn').onclick = () => { $('#preroll').value = settings.preroll; $('#naming').value = settings.naming; $('#sheet').hidden = false; };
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
    document.body.classList.add('native'); $('#native-wrap').hidden = false;
    $('.big-btn span').textContent = 'פתח קובץ אחר…';
    try {
      N = await import('./native.js');
      N.onChanged && N.onChanged(() => { if (!$('#home').hidden) renderNative(); });
      N.onShared(f => { closeEditor(); if (P) { audio.pause(); save(); } loadFile(f); });
      const f = await N.pending(); if (f) loadFile(f);
      renderNative();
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
