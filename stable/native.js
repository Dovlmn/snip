// רגע אחד — bridge to the Android app (loaded only inside the installed APK).
// Recordings are read from the phone and copied into the app's private cache; nothing leaves the device.
import { Capacitor, registerPlugin } from './capacitor-core.js';

const R = registerPlugin('Recordings');

async function toFile(r) {
  const res = await fetch(Capacitor.convertFileSrc(r.path));
  if (!res.ok) throw new Error('קריאת הקובץ נכשלה (' + res.status + ')');
  const blob = await res.blob();
  return new File([blob], r.name, { type: blob.type || 'audio/mp4', lastModified: Date.now() });
}
export async function list(all) { return (await R.list({ all: !!all })).items || []; }
export async function open(item) { return toFile(await R.open({ id: item.id, name: item.name })); }
export async function pending() { const r = await R.takePending(); return r && r.path ? toFile(r) : null; }
export function onShared(cb) { R.addListener('shared', async r => cb(await toFile(r))); }

const b64 = blob => new Promise((res, rej) => { const fr = new FileReader();
  fr.onload = () => res(String(fr.result).split(',')[1]); fr.onerror = rej; fr.readAsDataURL(blob); });
export async function share(files, mime, title) {
  const paths = [];
  for (let i = 0; i < files.length; i++)
    paths.push((await R.putClip({ name: files[i].name, data: await b64(files[i].blob), first: i === 0 })).path);
  await R.shareClips({ paths, mime, title });
}

/** Save a joined recording into the phone, next to the first original. Sent in chunks to keep memory low. */
export async function saveJoined(blob, name, mime, likeId) {
  await R.saveBegin();
  const CH = 3 << 20;
  for (let o = 0; o < blob.size; o += CH) await R.saveChunk({ data: await b64(blob.slice(o, o + CH)) });
  return R.saveEnd({ name, mime, likeId });
}
/** Ask Android to move the originals to the trash (it shows its own confirmation). */
export async function trash(ids) { return R.trash({ ids }); }

/** Rename the real file in the phone (Android may ask you to allow it). */
export async function rename(id, name) { return R.rename({ id, name }); }
/** Fires after Android's own dialogs (allow change / move to trash) close. */
export function onChanged(cb) { R.addListener('changed', cb); }

/* ---------- the app's own library (private storage, see RecordingsPlugin) ---------- */
/** true when the installed APK already knows the library (older APKs get the new screen with an update notice) */
export async function libSupported() { try { await R.libIndexGet(); return true; } catch (e) { return false; } }
export async function libIndex() { const r = await R.libIndexGet(); try { return r.json ? JSON.parse(r.json) : null; } catch (e) { return null; } }
export async function libSaveIndex(obj) { await R.libIndexPut({ json: JSON.stringify(obj) }); }
export async function libImportMedia(item) { return R.libImportMedia({ id: item.id, name: item.name }); }
/** a file shared to the app from the recorder, WhatsApp, Files… (already copied to the cache) */
export function onSharedRaw(cb) { R.addListener('shared', r => cb(r)); }
export async function pendingRaw() { const r = await R.takePending(); return r && r.path ? r : null; }
export async function libImportCached(r) { return R.libImportCached({ path: r.path, name: r.name }); }
/** write a Blob/File (picked file, joined recording) into the library, in chunks */
export async function libWrite(blob, name) {
  await R.saveBegin();
  const CH = 3 << 20;
  for (let o = 0; o < blob.size; o += CH) await R.saveChunk({ data: await b64(blob.slice(o, o + CH)) });
  return R.libWriteEnd({ name });
}
export async function libOpen(it) { const r = await R.libPath({ file: it.file }); return toFile({ path: r.path, name: it.name }); }
export async function libDelete(files) { return R.libDelete({ files }); }
export async function libShare(it, mime) { return R.libShare({ file: it.file, name: it.name, mime }); }
export async function libExport(it, mime) { return R.libExport({ file: it.file, name: it.name, mime }); }

/* ---------- automatic backup to a folder on the phone ---------- */
export async function backupInfo() { try { return await R.backupInfo(); } catch (e) { return null; } }
export async function backupPick() { return R.backupPick(); }
export async function backupSync(index, marks) { return R.backupSync({ index: JSON.stringify(index), marks: JSON.stringify(marks) }); }
export async function backupRestore() { const r = await R.backupRestore(); return { index: JSON.parse(r.index || '{}'), marks: JSON.parse(r.marks || '[]'), copied: r.copied }; }

/* ---------- the app itself ---------- */
export async function appInfo() { try { return await R.appInfo(); } catch (e) { return null; } }
export async function updateApk(url) { return R.updateApk({ url }); }
export async function askAudio() { try { await R.list({ all: false }); return true; } catch (e) { return false; } }
