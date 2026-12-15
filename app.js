import { openAudio } from './cutter.js';

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const audio = $('#audio');
const COLORS = ['--seg1', '--seg2', '--seg3', '--seg4', '--seg5', '--seg6'];
const SPEEDS = [1, 1.25, 1.5, 1.75, 2];

/* ---------- local storage (IndexedDB, on this device only) ---------- */
const dbp = new Promise((res, rej) => {
  const r = indexedDB.open('gzir', 1);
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
let src = null;          // cutter handle
let url = null;          // object URL for playback
let P = null;            // project {id, fileName, title, segs, pos, duration, updated}
let openId = null;       // segment awaiting its end
let previewEnd = null;   // stop time when previewing a segment
let settings = { preroll: 3, naming: 'full', speed: 1 };
let saveT = null;

const fmt = t => { t = Math.max(0, t || 0); const h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60), s = Math.floor(t % 60);
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0'); };
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const dur = () => (src && src.duration) || audio.duration || 0;
const now = () => audio.currentTime || 0;
const uid = () => Math.random().toString(36).slice(2, 9);

function save() { clearTimeout(saveT); saveT = setTimeout(() => { if (P) { P.pos = now(); P.updated = Date.now(); dbPut(P); } }, 400); }

function toast(msg, action, fn, ms = 3500) {
  const t = $('#toast'); t.innerHTML = ''; t.append(msg);
  if (action) { const b = document.createElement('button'); b.textContent = action; b.onclick = () => { t.hidden = true; fn(); }; t.append(b); }
  t.hidden = false; clearTimeout(t._h); t._h = setTimeout(() => t.hidden = true, ms);
}
const busy = (on, text) => { $('#busy').hidden = !on; if (text) $('#busy-text').textContent = text; };

/* ---------- home ---------- */
async function renderRecent() {
  const all = (await dbAll()).sort((a, b) => b.updated - a.updated);
  $('#recent-wrap').hidden = !all.length;
  const ul = $('#recent'); ul.innerHTML = '';
  for (const p of all) {
    const li = document.createElement('li');
    const d = new Date(p.updated);
    li.innerHTML = `<div class="rt"><b></b><span></span></div><button aria-label="מחק">🗑</button>`;
    li.querySelector('b').textContent = p.title || p.fileName;
    li.querySelector('span').textContent = `${p.segs.length} קטעים · ${d.toLocaleDateString('he-IL')} · ${p.fileName}`;
    li.querySelector('.rt').onclick = () => { toast(`בחר את הקובץ "${p.fileName}"`); $('#filepick').click(); };
    li.querySelector('button').onclick = async () => {
      await dbDel(p.id); renderRecent();
      toast('הסימונים נמחקו', 'בטל', async () => { await dbPut(p); renderRecent(); });
    };
    ul.append(li);
  }
}

$('#filepick').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (f) loadFile(f);
});

async function loadFile(f) {
  busy(true, 'פותח את ההקלטה…');
  try {
    src = await openAudio(f);
  } catch (err) { busy(false); toast(err.message || 'לא הצלחתי לפתוח את הקובץ', null, null, 5000); return; }
  if (url) URL.revokeObjectURL(url);
  url = URL.createObjectURL(f);
  audio.src = url;
  src.file = f;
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
  setupMediaSession();
  renderAll();
  if (P.segs.length) toast(`ממשיכים מ-${fmt(P.pos)} · ${P.segs.length} קטעים שמורים`);
}

$('#back').onclick = () => { audio.pause(); save(); $('#player').hidden = true; $('#home').hidden = false; renderRecent(); };
$('#title').oninput = e => { P.title = e.target.value; save(); };

/* ---------- transport ---------- */
const playBtn = $('#play');
playBtn.onclick = () => audio.paused ? audio.play() : audio.pause();
audio.onplay = audio.onpause = () => { playBtn.textContent = audio.paused ? '▶' : '❚❚'; if (audio.paused) save(); setMSState(); };
$$('[data-skip]').forEach(b => b.onclick = () => seek(now() + +b.dataset.skip));
function seek(t) { previewEnd = null; audio.currentTime = clamp(t, 0, dur()); tick(); save(); }
$('#speed').onclick = () => {
  settings.speed = SPEEDS[(SPEEDS.indexOf(settings.speed) + 1) % SPEEDS.length];
  audio.playbackRate = settings.speed; kvSet('settings', settings); renderSpeed();
};
const renderSpeed = () => $('#speed').innerHTML = `מהירות <bdi dir="ltr">${settings.speed}×</bdi>`;

// timeline seek (tap / drag)
const tl = $('#timeline');
function tlSeek(e) { const r = tl.getBoundingClientRect(); seek((e.clientX - r.left) / r.width * dur()); }
tl.addEventListener('pointerdown', e => { tl.setPointerCapture(e.pointerId); tlSeek(e);
  const mv = ev => tlSeek(ev); tl.addEventListener('pointermove', mv);
  tl.addEventListener('pointerup', () => tl.removeEventListener('pointermove', mv), { once: true }); });

function tick() {
  const t = now(), d = dur() || 1;
  $('#t-cur').textContent = fmt(t); $('#t-dur').textContent = fmt(d);
  const pct = (t / d * 100) + '%';
  $('#tl-fill').style.width = pct; $('#tl-head').style.left = `calc(${pct} - 1px)`;
  if (previewEnd != null && t >= previewEnd) { audio.pause(); previewEnd = null; }
  if (openId) { renderOpenLive(); renderTimelineSegs(); }
}
audio.ontimeupdate = tick;
(function raf() { if (!audio.paused) tick(); requestAnimationFrame(raf); })();
setInterval(() => { if (!audio.paused) save(); }, 5000);

/* ---------- marking ---------- */
function sortSegs() { P.segs.sort((a, b) => a.start - b.start); }
function toggleMark() {
  if (!P) return;
  const t = now();
  if (!openId) {
    const s = { id: uid(), name: '', start: Math.max(0, t - settings.preroll), end: null };
    P.segs.push(s); openId = s.id; sortSegs();
    vibrate(20); toast(`התחלה סומנה ב-${fmt(s.start)}`);
  } else {
    const s = P.segs.find(x => x.id === openId);
    s.end = Math.max(t, s.start + 1); openId = null;
    vibrate([20, 60, 20]); toast(`קטע נשמר · ${fmt(s.end - s.start)}`);
    focusName(s.id);
  }
  save(); renderAll();
}
function grab(sec) {
  if (!P) return;
  const t = now(); const s = { id: uid(), name: '', start: Math.max(0, t - sec), end: Math.max(t, 1) };
  P.segs.push(s); sortSegs(); save(); renderAll(); vibrate([20, 60, 20]);
  toast(`נתפסו ${sec} השניות האחרונות`); focusName(s.id);
}
const vibrate = p => { try { navigator.vibrate && navigator.vibrate(p); } catch (e) { } };
$('#mark').onclick = toggleMark;
$$('[data-grab]').forEach(b => b.onclick = () => grab(+b.dataset.grab));
function focusName(id) { /* focusing pops the keyboard on phones while listening — only highlight */
  const el = document.querySelector(`[data-id="${id}"]`); if (el) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }

/* ---------- segments ---------- */
function colorOf(i) { return `var(${COLORS[i % COLORS.length]})`; }
function renderAll() { renderSegs(); renderTimelineSegs(); renderMarkBtn(); renderSpeed(); tick(); }
function renderMarkBtn() {
  const open = !!openId; $('#mark').classList.toggle('open', open);
  $('#mark-main').textContent = open ? 'סמן סוף' : 'סמן התחלה';
  $('#mark-sub').textContent = open ? 'הקטע פתוח — לחץ כשהוא נגמר' :
    (settings.preroll ? `חוזר אוטומטית ${settings.preroll} שניות אחורה` : 'מהנקודה הנוכחית');
}
function renderTimelineSegs() {
  const box = $('#tl-segs'); box.innerHTML = ''; const d = dur() || 1;
  P.segs.forEach((s, i) => { const e = s.end ?? now(); const el = document.createElement('div');
    el.className = 'tl-seg' + (s.end == null ? ' open' : '');
    el.style.left = (s.start / d * 100) + '%'; el.style.width = Math.max(0.4, (e - s.start) / d * 100) + '%';
    el.style.background = colorOf(i); box.append(el); });
}
function renderOpenLive() {
  const s = P.segs.find(x => x.id === openId); const li = s && document.querySelector(`[data-id="${s.id}"]`);
  if (li) { li.querySelector('.e-end').textContent = fmt(now()); li.querySelector('.dur').textContent = fmt(now() - s.start); }
}
function renderSegs() {
  const ul = $('#segs'); ul.innerHTML = '';
  $('#segs-empty').hidden = !!P.segs.length;
  const closed = P.segs.filter(s => s.end != null).length;
  $('#export').disabled = !closed;
  $('#export').textContent = closed ? `שלח ${closed === 1 ? 'את הקטע' : `את כל ${closed} הקטעים`}` : 'שלח את הקטעים';
  P.segs.forEach((s, i) => {
    const open = s.end == null;
    const li = document.createElement('li'); li.className = 'seg' + (open ? ' open' : ''); li.dataset.id = s.id;
    li.style.setProperty('--c', colorOf(i));
    li.innerHTML = `
      <div class="seg-top">
        <span class="seg-num">${i + 1}</span>
        <input class="seg-name" placeholder="שם הקטע" enterkeyhint="done">
        <span class="dur">${fmt((s.end ?? now()) - s.start)}</span>
        <button class="seg-act a-play" aria-label="השמע קטע">▶</button>
        <button class="seg-act a-share" aria-label="שלח קטע" ${open ? 'disabled' : ''}>⇪</button>
        <button class="seg-act a-del" aria-label="מחק">✕</button>
      </div>
      <div class="seg-time" dir="ltr">
        <div class="edge"><button class="s-m">−1</button><b class="e-start">${fmt(s.start)}</b><button class="s-p">+1</button><button class="here s-h">כאן</button></div>
        <div class="edge"><button class="here e-h">כאן</button><button class="e-m">−1</button><b class="e-end">${open ? fmt(now()) : fmt(s.end)}</b><button class="e-p">+1</button></div>
      </div>`;
    const name = li.querySelector('.seg-name'); name.value = s.name;
    name.oninput = () => { s.name = name.value; save(); };
    name.onkeydown = e => { if (e.key === 'Enter') name.blur(); };
    li.querySelector('.a-play').onclick = () => { audio.currentTime = s.start; previewEnd = s.end ?? null; audio.play(); };
    li.querySelector('.a-share').onclick = () => exportSegs([s]);
    li.querySelector('.a-del').onclick = () => {
      const idx = P.segs.indexOf(s); P.segs.splice(idx, 1); if (openId === s.id) openId = null; save(); renderAll();
      toast('הקטע נמחק', 'בטל', () => { P.segs.splice(idx, 0, s); save(); renderAll(); });
    };
    const adj = (k, dv) => { if (k === 'end' && s.end == null) return;
      s[k] = clamp(s[k] + dv, 0, dur()); if (s.end != null && s.end - s.start < 1) { if (k === 'start') s.start = s.end - 1; else s.end = s.start + 1; }
      sortSegs(); save(); renderAll(); };
    li.querySelector('.s-m').onclick = () => adj('start', -1);
    li.querySelector('.s-p').onclick = () => adj('start', +1);
    li.querySelector('.e-m').onclick = () => adj('end', -1);
    li.querySelector('.e-p').onclick = () => adj('end', +1);
    li.querySelector('.s-h').onclick = () => { s.start = now(); if (s.end != null && s.end <= s.start) s.end = s.start + 1; sortSegs(); save(); renderAll(); };
    li.querySelector('.e-h').onclick = () => { s.end = Math.max(now(), s.start + 1); if (openId === s.id) openId = null; sortSegs(); save(); renderAll(); };
    ul.append(li);
  });
}

/* ---------- export ---------- */
const clean = s => s.replace(/[\\/:*?"<>|\n\r\t]+/g, ' ').replace(/\s+/g, ' ').trim();
function fileName(s, i) {
  const ext = src.ext; const seg = clean(s.name) || `קטע ${i + 1}`;
  if (settings.naming === 'seg') return `${seg}.${ext}`;
  return `${clean(P.title) || 'הקלטה'} - ${String(i + 1).padStart(2, '0')} - ${seg}.${ext}`;
}
function shareTypes() { return src.kind === 'm4a' ? ['audio/mp4', 'audio/x-m4a', 'audio/m4a', 'audio/aac'] : [src.mime]; }

async function exportSegs(list) {
  list = (list || P.segs).filter(s => s.end != null);
  if (!list.length) return;
  busy(true, list.length > 1 ? `גוזר ${list.length} קטעים…` : 'גוזר…');
  let files = [];
  try {
    for (const s of list) {
      const i = P.segs.indexOf(s); const blob = await src.cut(s.start, s.end);
      files.push({ blob, name: fileName(s, i) });
    }
  } catch (e) { busy(false); toast('הגזירה נכשלה: ' + (e.message || e), null, null, 5000); return; }
  busy(false);
  // share sheet (Drive, WhatsApp, Files…) — pick a MIME the platform accepts
  if (navigator.canShare) {
    for (const type of shareTypes()) {
      const fs = files.map(f => new File([f.blob], f.name, { type }));
      if (navigator.canShare({ files: fs })) {
        try { await navigator.share({ files: fs, title: P.title }); toast('נשלח ✓'); }
        catch (e) { if (e.name !== 'AbortError') downloadAll(files); }
        return;
      }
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
  if (!('mediaSession' in navigator)) return;
  const ms = navigator.mediaSession;
  ms.metadata = new MediaMetadata({ title: P.title, artist: 'גזיר', artwork: [{ src: 'icon-512.png', sizes: '512x512', type: 'image/png' }] });
  const h = (a, f) => { try { ms.setActionHandler(a, f); } catch (e) { } };
  h('play', () => audio.play()); h('pause', () => audio.pause());
  h('seekbackward', d => seek(now() - ((d && d.seekOffset) || 10)));
  h('seekforward', d => seek(now() + ((d && d.seekOffset) || 10)));
  h('seekto', d => seek(d.seekTime));
  h('nexttrack', () => toggleMark());
  h('previoustrack', () => grab(30));
}
function setMSState() {
  if (!('mediaSession' in navigator) || !dur()) return;
  try { navigator.mediaSession.setPositionState({ duration: dur(), playbackRate: audio.playbackRate, position: clamp(now(), 0, dur()) }); } catch (e) { }
}

/* ---------- keyboard (iPad / computer) ---------- */
document.addEventListener('keydown', e => {
  if ($('#player').hidden || e.target.matches('input,select')) return;
  if (e.code === 'Space') { e.preventDefault(); playBtn.click(); }
  else if (e.key === 'm' || e.key === 'M' || e.key === 'צ') toggleMark();
  else if (e.key === 'ArrowLeft') seek(now() - 10);
  else if (e.key === 'ArrowRight') seek(now() + 10);
});

/* ---------- settings ---------- */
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
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js');
})();
