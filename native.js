// סניפ — bridge to the Android app (loaded only inside the installed APK).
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
