// סניפ — lossless audio cutter. Reads only the bytes it needs from the File/Blob.
// Supports MP4/M4A (AAC/ALAC), MP3, WAV. No decoding, no network.

const rd = async (blob, off, len) =>
  new DataView(await blob.slice(off, off + len).arrayBuffer());
const fourcc = (dv, o) =>
  String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));

/* ---------------- activity map (no decoding) ----------------
   Compressed frame size tracks how much is going on in the sound:
   silence makes small frames, speech and music larger ones. An approximation, not a waveform. */
function frameActivity(times, sizes) {
  const n = sizes.length; const step = Math.max(1, Math.floor(n / 5000)); const smp = [];
  for (let i = 0; i < n; i += step) smp.push(sizes[i]);
  smp.sort((a, b) => a - b);
  const lo = smp[Math.floor(smp.length * 0.05)] || 0, hi = Math.max(lo + 1, smp[Math.floor(smp.length * 0.985)] || lo + 1);
  return async (t0, t1, m) => {
    const out = new Float32Array(m); let a = 0, b = n;
    while (a < b) { const c = (a + b) >> 1; if (times[c] < t0) a = c + 1; else b = c; }
    let i = a;
    for (let k = 0; k < m; k++) {
      const be = t0 + (k + 1) * (t1 - t0) / m; let sum = 0, c = 0;
      while (i < n && times[i] < be) { sum += sizes[i]; c++; i++; }
      out[k] = c ? Math.min(1, Math.max(0, (sum / c - lo) / (hi - lo))) : (k ? out[k - 1] : 0);
    }
    return out;
  };
}

/* ---------------- format detection ---------------- */
export async function openAudio(blob) {
  const head = await rd(blob, 0, Math.min(16, blob.size));
  if (head.byteLength >= 12 && fourcc(head, 4) === 'ftyp') return openMp4(blob);
  if (head.byteLength >= 12 && fourcc(head, 0) === 'RIFF' && fourcc(head, 8) === 'WAVE') return openWav(blob);
  // MP3: ID3 tag or frame sync
  if ((head.getUint8(0) === 0x49 && head.getUint8(1) === 0x44 && head.getUint8(2) === 0x33) ||
      (head.getUint8(0) === 0xff && (head.getUint8(1) & 0xe0) === 0xe0)) return openMp3(blob);
  // some MP4s start with another box (e.g. 'wide' / 'free') before ftyp
  try { return await openMp4(blob); } catch (e) { /* fallthrough */ }
  throw new Error('פורמט הקובץ לא נתמך. נתמכים: M4A, MP3, WAV.');
}

/* ---------------- MP4 / M4A ---------------- */
async function topBoxes(blob) {
  const boxes = [];
  let off = 0;
  while (off + 8 <= blob.size) {
    const h = await rd(blob, off, 16);
    let size = h.getUint32(0);
    const type = fourcc(h, 4);
    let hdr = 8;
    if (size === 1) { size = Number(h.getBigUint64(8)); hdr = 16; }
    else if (size === 0) size = blob.size - off;
    if (size < 8) break;
    boxes.push({ type, off, size, hdr });
    off += size;
  }
  return boxes;
}

function childBoxes(buf, start, end) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const out = [];
  let o = start;
  while (o + 8 <= end) {
    let size = dv.getUint32(o);
    const type = fourcc(dv, o + 4);
    let hdr = 8;
    if (size === 1) { size = Number(dv.getBigUint64(o + 8)); hdr = 16; }
    else if (size === 0) size = end - o;
    if (size < 8 || o + size > end) break;
    out.push({ type, off: o, size, hdr });
    o += size;
  }
  return out;
}
const find = (buf, start, end, type) => childBoxes(buf, start, end).find(b => b.type === type);
const findAll = (buf, start, end, type) => childBoxes(buf, start, end).filter(b => b.type === type);

async function openMp4(blob) {
  const tops = await topBoxes(blob);
  const moovB = tops.find(b => b.type === 'moov');
  if (!moovB) throw new Error('קובץ MP4 בלי moov');
  const moov = new Uint8Array(await blob.slice(moovB.off, moovB.off + moovB.size).arrayBuffer());
  const dv = new DataView(moov.buffer);
  let track = null;
  for (const trak of findAll(moov, moovB.hdr, moov.length, 'trak')) {
    const ts = trak.off + trak.hdr, te = trak.off + trak.size;
    const mdia = find(moov, ts, te, 'mdia'); if (!mdia) continue;
    const ms = mdia.off + mdia.hdr, me = mdia.off + mdia.size;
    const hdlr = find(moov, ms, me, 'hdlr'); if (!hdlr) continue;
    if (fourcc(dv, hdlr.off + hdlr.hdr + 8) !== 'soun') continue;
    track = { mdia, ms, me }; break;
  }
  if (!track) throw new Error('לא נמצא ערוץ שמע בקובץ');
  const { ms, me } = track;
  const mdhd = find(moov, ms, me, 'mdhd');
  const mv = dv.getUint8(mdhd.off + mdhd.hdr);
  const timescale = dv.getUint32(mdhd.off + mdhd.hdr + (mv === 1 ? 20 : 12));
  // source edit list: player time 0 == media time `shift` (AAC priming)
  let shift = 0;
  for (const trak of findAll(moov, moovB.hdr, moov.length, 'trak')) {
    if (!(trak.off < track.mdia.off && track.mdia.off < trak.off + trak.size)) continue;
    const edts = find(moov, trak.off + trak.hdr, trak.off + trak.size, 'edts');
    const elst = edts && find(moov, edts.off + edts.hdr, edts.off + edts.size, 'elst');
    if (elst) { const v = dv.getUint8(elst.off + elst.hdr); const q = elst.off + elst.hdr + 8;
      const mt = v === 1 ? Number(dv.getBigInt64(q + 8)) : dv.getInt32(q + 4); if (mt > 0) shift = mt; }
  }
  const minf = find(moov, ms, me, 'minf');
  const stbl = find(moov, minf.off + minf.hdr, minf.off + minf.size, 'stbl');
  const ss = stbl.off + stbl.hdr, se = stbl.off + stbl.size;
  const box = t => find(moov, ss, se, t);
  const stsdB = box('stsd');
  const stsd = moov.slice(stsdB.off, stsdB.off + stsdB.size);

  // sizes
  const stsz = box('stsz');
  const p = stsz.off + stsz.hdr + 4;
  const uniform = dv.getUint32(p), n = dv.getUint32(p + 4);
  const sizes = new Uint32Array(n);
  for (let i = 0; i < n; i++) sizes[i] = uniform || dv.getUint32(p + 8 + i * 4);

  // durations -> start ticks
  const starts = new Float64Array(n + 1);
  const stts = box('stts');
  { let q = stts.off + stts.hdr + 4; const cnt = dv.getUint32(q); q += 4; let i = 0, t = 0;
    for (let e = 0; e < cnt; e++) { const c = dv.getUint32(q), d = dv.getUint32(q + 4); q += 8;
      for (let k = 0; k < c && i < n; k++) { starts[i++] = t; t += d; } }
    while (i < n) starts[i++] = t; starts[n] = t; }

  // chunk offsets
  let chunkOffs;
  const stco = box('stco'), co64 = box('co64');
  if (stco) { let q = stco.off + stco.hdr + 4; const c = dv.getUint32(q); q += 4;
    chunkOffs = new Float64Array(c); for (let i = 0; i < c; i++) chunkOffs[i] = dv.getUint32(q + i * 4); }
  else { let q = co64.off + co64.hdr + 4; const c = dv.getUint32(q); q += 4;
    chunkOffs = new Float64Array(c); for (let i = 0; i < c; i++) chunkOffs[i] = Number(dv.getBigUint64(q + i * 8)); }

  // sample offsets via stsc
  const offsets = new Float64Array(n);
  const stsc = box('stsc');
  { let q = stsc.off + stsc.hdr + 4; const cnt = dv.getUint32(q); q += 4;
    const ent = []; for (let e = 0; e < cnt; e++) { ent.push([dv.getUint32(q), dv.getUint32(q + 4)]); q += 12; }
    let s = 0;
    for (let e = 0; e < ent.length; e++) {
      const first = ent[e][0] - 1, last = e + 1 < ent.length ? ent[e + 1][0] - 1 : chunkOffs.length;
      for (let c = first; c < last && s < n; c++) {
        let o = chunkOffs[c];
        for (let k = 0; k < ent[e][1] && s < n; k++) { offsets[s] = o; o += sizes[s]; s++; }
      }
    } }

  const duration = (starts[n] - shift) / timescale;
  const secs = new Float64Array(n); for (let i = 0; i < n; i++) secs[i] = (starts[i] - shift) / timescale;
  return {
    kind: 'm4a', ext: 'm4a', mime: 'audio/mp4', duration, activity: frameActivity(secs, sizes),
    async cut(t0, t1) { return cutMp4(blob, { timescale, sizes, starts, offsets, stsd, n, shift }, t0, t1); },
    _join: { blob, timescale, sizes, starts, offsets, stsd, n, shift },
  };
}

function u32(v) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v); return b; }
function boxOf(type, ...parts) {
  const len = 8 + parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(len); const dv = new DataView(out.buffer);
  dv.setUint32(0, len); for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let o = 8; for (const p of parts) { out.set(p, o); o += p.length; } return out;
}
function bytes(...vals) { // [bits, value] pairs
  const len = vals.reduce((a, [b]) => a + b / 8, 0);
  const out = new Uint8Array(len); const dv = new DataView(out.buffer); let o = 0;
  for (const [b, v] of vals) { if (b === 8) dv.setUint8(o, v); else if (b === 16) dv.setUint16(o, v); else dv.setUint32(o, v); o += b / 8; }
  return out;
}
const str = s => Uint8Array.from(s, c => c.charCodeAt(0));
const MATRIX = bytes([32, 0x10000], [32, 0], [32, 0], [32, 0], [32, 0x10000], [32, 0], [32, 0], [32, 0], [32, 0x40000000]);

async function cutMp4(blob, T, t0, t1) {
  const { timescale, sizes, starts, offsets, stsd, n, shift } = T;
  const tk0 = t0 * timescale + shift, tk1 = t1 * timescale + shift;
  let i0 = 0; while (i0 < n - 1 && starts[i0 + 1] <= tk0) i0++;
  let i1 = i0; while (i1 < n - 1 && starts[i1 + 1] < tk1) i1++;
  // one extra frame before the cut so the decoder warms up; hidden by an edit list
  const pre = i0 > 0 ? 1 : 0; const a = i0 - pre, cnt = i1 - a + 1;
  // gather sample bytes, reading contiguous runs together
  const total = Array.from({ length: cnt }, (_, k) => sizes[a + k]).reduce((x, y) => x + y, 0);
  const data = new Uint8Array(total);
  let w = 0, k = a;
  while (k <= i1) {
    let e = k, end = offsets[k] + sizes[k];
    while (e + 1 <= i1 && offsets[e + 1] === end) { e++; end += sizes[e]; }
    const chunk = new Uint8Array(await blob.slice(offsets[k], end).arrayBuffer());
    data.set(chunk, w); w += chunk.length; k = e + 1;
  }
  // tables
  const durs = []; for (let s = a; s <= i1; s++) durs.push(starts[s + 1] - starts[s]);
  const runs = []; for (const d of durs) { const r = runs[runs.length - 1]; if (r && r[1] === d) r[0]++; else runs.push([1, d]); }
  const mediaDur = durs.reduce((x, y) => x + y, 0);
  const skip = pre ? durs[0] : 0; const shownDur = mediaDur - skip;
  const stts = boxOf('stts', bytes([32, 0], [32, runs.length]), ...runs.map(([c, d]) => bytes([32, c], [32, d])));
  const stsc = boxOf('stsc', bytes([32, 0], [32, 1], [32, 1], [32, cnt], [32, 1]));
  const stszT = new Uint8Array(cnt * 4); { const dv = new DataView(stszT.buffer); for (let s = 0; s < cnt; s++) dv.setUint32(s * 4, sizes[a + s]); }
  const stsz = boxOf('stsz', bytes([32, 0], [32, 0], [32, cnt]), stszT);
  const build = (chunkOff) => {
    const stco = boxOf('stco', bytes([32, 0], [32, 1], [32, chunkOff]));
    const stbl = boxOf('stbl', stsd, stts, stsc, stsz, stco);
    const dinf = boxOf('dinf', boxOf('dref', bytes([32, 0], [32, 1]), boxOf('url ', bytes([32, 1]))));
    const minf = boxOf('minf', boxOf('smhd', bytes([32, 0], [16, 0], [16, 0])), dinf, stbl);
    const hdlr = boxOf('hdlr', bytes([32, 0], [32, 0]), str('soun'), new Uint8Array(12), str('SoundHandler\0'));
    const mdhd = boxOf('mdhd', bytes([32, 0], [32, 0], [32, 0], [32, timescale], [32, mediaDur], [16, 0x55c4], [16, 0]));
    const mdia = boxOf('mdia', mdhd, hdlr, minf);
    const elst = boxOf('elst', bytes([32, 0], [32, 1], [32, shownDur], [32, skip], [16, 1], [16, 0]));
    const edts = boxOf('edts', elst);
    const tkhd = boxOf('tkhd', bytes([32, 7], [32, 0], [32, 0], [32, 1], [32, 0], [32, shownDur], [32, 0], [32, 0],
      [16, 0], [16, 0], [16, 0x0100], [16, 0]), MATRIX, bytes([32, 0], [32, 0]));
    const trak = boxOf('trak', tkhd, edts, mdia);
    const mvhd = boxOf('mvhd', bytes([32, 0], [32, 0], [32, 0], [32, timescale], [32, shownDur], [32, 0x10000], [16, 0x0100], [16, 0],
      [32, 0], [32, 0]), MATRIX, new Uint8Array(24), bytes([32, 2]));
    return boxOf('moov', mvhd, trak);
  };
  const ftyp = boxOf('ftyp', str('M4A '), bytes([32, 0]), str('M4A '), str('mp42'), str('isom'));
  let moov = build(0);
  moov = build(ftyp.length + moov.length + 8);
  const mdatHdr = bytes([32, data.length + 8]); const mdatType = str('mdat');
  return new Blob([ftyp, moov, mdatHdr, mdatType, data], { type: 'audio/mp4' });
}

/* ---------------- WAV ---------------- */
async function openWav(blob) {
  let off = 12, fmt = null, dataOff = 0, dataLen = 0;
  while (off + 8 <= blob.size) {
    const h = await rd(blob, off, 8); const id = fourcc(h, 0); const len = h.getUint32(4, true);
    if (id === 'fmt ') fmt = new Uint8Array(await blob.slice(off + 8, off + 8 + len).arrayBuffer());
    if (id === 'data') { dataOff = off + 8; dataLen = Math.min(len, blob.size - off - 8); break; }
    off += 8 + len + (len & 1);
  }
  if (!fmt || !dataOff) throw new Error('קובץ WAV פגום');
  const f = new DataView(fmt.buffer); const byteRate = f.getUint32(8, true), align = f.getUint16(12, true), bits = f.getUint16(14, true);
  return {
    kind: 'wav', ext: 'wav', mime: 'audio/wav', duration: dataLen / byteRate, _join: { blob, fmt, dataOff, dataLen },
    async activity(t0, t1, m) { // sample a small window per bucket
      const out = new Float32Array(m); if (bits !== 16) return out.fill(0.5);
      for (let k = 0; k < m; k++) {
        const t = t0 + (k + 0.5) * (t1 - t0) / m; const o = Math.floor(t * byteRate / align) * align;
        if (o < 0 || o >= dataLen) continue;
        const dv = await rd(blob, dataOff + o, Math.min(2048, dataLen - o)); let ss = 0, c = 0;
        for (let j = 0; j + 1 < dv.byteLength; j += 2) { const v = dv.getInt16(j, true); ss += v * v; c++; }
        out[k] = c ? Math.min(1, Math.sqrt(Math.sqrt(ss / c) / 12000)) : 0;
      }
      return out;
    },
    async cut(t0, t1) {
      const s = Math.floor(t0 * byteRate / align) * align, e = Math.min(dataLen, Math.ceil(t1 * byteRate / align) * align);
      const len = e - s;
      const hdr = new Uint8Array(12 + 8 + fmt.length + 8); const dv = new DataView(hdr.buffer);
      hdr.set(str('RIFF'), 0); dv.setUint32(4, hdr.length - 8 + len, true); hdr.set(str('WAVE'), 8);
      hdr.set(str('fmt '), 12); dv.setUint32(16, fmt.length, true); hdr.set(fmt, 20);
      hdr.set(str('data'), 20 + fmt.length); dv.setUint32(24 + fmt.length, len, true);
      return new Blob([hdr, blob.slice(dataOff + s, dataOff + e)], { type: 'audio/wav' });
    },
  };
}

/* ---------------- MP3 ---------------- */
const BR = { // kbps [version1][layer] tables
  1: { 1: [0,32,64,96,128,160,192,224,256,288,320,352,384,416,448], 2: [0,32,48,56,64,80,96,112,128,160,192,224,256,320,384], 3: [0,32,40,48,56,64,80,96,112,128,160,192,224,256,320] },
  2: { 1: [0,32,48,56,64,80,96,112,128,144,160,176,192,224,256], 2: [0,8,16,24,32,40,48,56,64,80,96,112,128,144,160], 3: [0,8,16,24,32,40,48,56,64,80,96,112,128,144,160] },
};
const SR = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

async function openMp3(blob) {
  let start = 0;
  const h = await rd(blob, 0, 10);
  if (fourcc(h, 0).startsWith('ID3')) {
    const sz = ((h.getUint8(6) & 0x7f) << 21) | ((h.getUint8(7) & 0x7f) << 14) | ((h.getUint8(8) & 0x7f) << 7) | (h.getUint8(9) & 0x7f);
    start = 10 + sz + ((h.getUint8(5) & 0x10) ? 10 : 0);
  }
  // index frames: [offset, time]
  const offs = [], times = []; let t = 0, pos = start; const CH = 4 << 20;
  let buf = new Uint8Array(0), bufStart = start;
  while (pos < blob.size) {
    if (pos + 4 > bufStart + buf.length) {
      buf = new Uint8Array(await blob.slice(pos, Math.min(blob.size, pos + CH)).arrayBuffer()); bufStart = pos;
      if (buf.length < 4) break;
    }
    const i = pos - bufStart;
    const b1 = buf[i], b2 = buf[i + 1], b3 = buf[i + 2];
    if (b1 !== 0xff || (b2 & 0xe0) !== 0xe0) { pos++; continue; }
    const ver = (b2 >> 3) & 3, layer = 4 - ((b2 >> 1) & 3), bri = b3 >> 4, sri = (b3 >> 2) & 3, pad = (b3 >> 1) & 1;
    if (ver === 1 || layer === 4 || bri === 0 || bri === 15 || sri === 3) { pos++; continue; }
    const sr = SR[ver][sri], kbps = BR[ver === 3 ? 1 : 2][layer][bri];
    const spf = layer === 1 ? 384 : (layer === 3 && ver !== 3 ? 576 : 1152);
    const len = layer === 1 ? (Math.floor(12000 * kbps / sr) + pad) * 4 : Math.floor((spf / 8) * kbps * 1000 / sr) + pad;
    if (len < 4) { pos++; continue; }
    offs.push(pos); times.push(t); t += spf / sr; pos += len;
  }
  if (!offs.length) throw new Error('קובץ MP3 פגום');
  offs.push(pos); times.push(t);
  const fsz = new Float64Array(offs.length - 1); for (let i = 0; i < fsz.length; i++) fsz[i] = offs[i + 1] - offs[i];
  return {
    kind: 'mp3', ext: 'mp3', mime: 'audio/mpeg', duration: t, _join: { blob, start: offs[0], end: offs[offs.length - 1] }, activity: frameActivity(Float64Array.from(times.slice(0, -1)), fsz),
    async cut(t0, t1) {
      let a = 0; while (a < times.length - 2 && times[a + 1] <= t0) a++;
      let b = a; while (b < times.length - 2 && times[b + 1] < t1) b++;
      return new Blob([blob.slice(offs[a], offs[b + 1])], { type: 'audio/mpeg' });
    },
  };
}

/* ---------------- joining recordings that continue each other ----------------
   Builds one file from several, losslessly. The new file only references the original bytes,
   so even long recordings are joined without copying them in memory. */
export async function joinAudio(blobs) {
  const parts = []; for (const b of blobs) parts.push(await openAudio(b));
  const kind = parts[0].kind;
  if (parts.some(p => p.kind !== kind)) throw new Error('אפשר לחבר רק הקלטות מאותו סוג (למשל כולן M4A).');
  if (kind === 'wav') {
    const fmt = parts[0]._join.fmt;
    if (parts.some(p => p._join.fmt.length !== fmt.length || p._join.fmt.some((v, i) => v !== fmt[i])))
      throw new Error('ההקלטות הוקלטו בהגדרות שונות ואי אפשר לחבר אותן.');
    const len = parts.reduce((a, p) => a + p._join.dataLen, 0);
    const hdr = new Uint8Array(20 + fmt.length + 8); const dv = new DataView(hdr.buffer);
    hdr.set(str('RIFF'), 0); dv.setUint32(4, hdr.length - 8 + len, true); hdr.set(str('WAVE'), 8);
    hdr.set(str('fmt '), 12); dv.setUint32(16, fmt.length, true); hdr.set(fmt, 20);
    hdr.set(str('data'), 20 + fmt.length); dv.setUint32(24 + fmt.length, len, true);
    return new Blob([hdr, ...parts.map(p => p._join.blob.slice(p._join.dataOff, p._join.dataOff + p._join.dataLen))], { type: 'audio/wav' });
  }
  if (kind === 'mp3') return new Blob(parts.map(p => p._join.blob.slice(p._join.start, p._join.end)), { type: 'audio/mpeg' });
  // MP4 / M4A
  const J = parts.map(p => p._join); const ts = J[0].timescale, stsd = J[0].stsd;
  // same codec, channels and sample rate (bitrate statistics inside stsd may differ — that's fine)
  const key = d => { const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
    return [fourcc(v, 20), v.getUint16(40), v.getUint32(48)].join('/'); };
  if (J.some(j => j.timescale !== ts || key(j.stsd) !== key(stsd)))
    throw new Error('ההקלטות הוקלטו בהגדרות שונות ואי אפשר לחבר אותן.');
  const sizes = [], durs = [], chunks = []; // chunk: {blob, off, len, count}
  J.forEach((j, f) => {
    // later files start with encoder priming; drop those first frames so the join is seamless
    let a = 0; if (f > 0 && j.shift) while (a < j.n - 1 && j.starts[a + 1] <= j.shift) a++;
    for (let i = a; i < j.n; ) {
      let e = i, end = j.offsets[i] + j.sizes[i];
      while (e + 1 < j.n && j.offsets[e + 1] === end) { e++; end += j.sizes[e]; }
      chunks.push({ blob: j.blob, off: j.offsets[i], len: end - j.offsets[i], count: e - i + 1 });
      for (let k = i; k <= e; k++) { sizes.push(j.sizes[k]); durs.push(j.starts[k + 1] - j.starts[k]); }
      i = e + 1;
    }
  });
  const cnt = sizes.length, mediaDur = durs.reduce((x, y) => x + y, 0), skip = J[0].shift || 0, shownDur = mediaDur - skip;
  const runs = []; for (const d of durs) { const r = runs[runs.length - 1]; if (r && r[1] === d) r[0]++; else runs.push([1, d]); }
  const stts = boxOf('stts', bytes([32, 0], [32, runs.length]), ...runs.map(([c, d]) => bytes([32, c], [32, d])));
  const sc = []; chunks.forEach((c, i) => { if (!sc.length || sc[sc.length - 1][1] !== c.count) sc.push([i + 1, c.count]); });
  const stsc = boxOf('stsc', bytes([32, 0], [32, sc.length]), ...sc.map(([f, c]) => bytes([32, f], [32, c], [32, 1])));
  const stszT = new Uint8Array(cnt * 4); { const dv = new DataView(stszT.buffer); sizes.forEach((v, i) => dv.setUint32(i * 4, v)); }
  const stsz = boxOf('stsz', bytes([32, 0], [32, 0], [32, cnt]), stszT);
  const build = base => {
    let o = base; const offs = chunks.map(c => { const x = o; o += c.len; return x; });
    const stco = boxOf('stco', bytes([32, 0], [32, offs.length]), ...offs.map(x => bytes([32, x])));
    const stbl = boxOf('stbl', stsd, stts, stsc, stsz, stco);
    const dinf = boxOf('dinf', boxOf('dref', bytes([32, 0], [32, 1]), boxOf('url ', bytes([32, 1]))));
    const minf = boxOf('minf', boxOf('smhd', bytes([32, 0], [16, 0], [16, 0])), dinf, stbl);
    const hdlr = boxOf('hdlr', bytes([32, 0], [32, 0]), str('soun'), new Uint8Array(12), str('SoundHandler\0'));
    const mdhd = boxOf('mdhd', bytes([32, 0], [32, 0], [32, 0], [32, ts], [32, mediaDur], [16, 0x55c4], [16, 0]));
    const mdia = boxOf('mdia', mdhd, hdlr, minf);
    const edts = boxOf('edts', boxOf('elst', bytes([32, 0], [32, 1], [32, shownDur], [32, skip], [16, 1], [16, 0])));
    const tkhd = boxOf('tkhd', bytes([32, 7], [32, 0], [32, 0], [32, 1], [32, 0], [32, shownDur], [32, 0], [32, 0],
      [16, 0], [16, 0], [16, 0x0100], [16, 0]), MATRIX, bytes([32, 0], [32, 0]));
    const trak = boxOf('trak', tkhd, edts, mdia);
    const mvhd = boxOf('mvhd', bytes([32, 0], [32, 0], [32, 0], [32, ts], [32, shownDur], [32, 0x10000], [16, 0x0100], [16, 0],
      [32, 0], [32, 0]), MATRIX, new Uint8Array(24), bytes([32, 2]));
    return boxOf('moov', mvhd, trak);
  };
  const ftyp = boxOf('ftyp', str('M4A '), bytes([32, 0]), str('M4A '), str('mp42'), str('isom'));
  const dataLen = chunks.reduce((a, c) => a + c.len, 0);
  let moov = build(0); moov = build(ftyp.length + moov.length + 8);
  return new Blob([ftyp, moov, bytes([32, dataLen + 8]), str('mdat'), ...chunks.map(c => c.blob.slice(c.off, c.off + c.len))], { type: 'audio/mp4' });
}
