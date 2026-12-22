/**
 * Muxer MP4 buatan sendiri (tanpa library).
 *
 * Encoder (WebCodecs) hanya menghasilkan potongan data terkompresi. Supaya bisa diputar,
 * potongan itu harus dibungkus dalam "kotak-kotak" (box) format MP4 / ISO BMFF:
 *
 *   ftyp  : jenis file
 *   moov  : daftar isi — ukuran, waktu, dan posisi setiap sampel (frame / potongan audio)
 *   mdat  : data video & audio terkompresi
 *
 * moov diletakkan sebelum mdat ("faststart") agar file bisa langsung diputar.
 */

export interface Sample {
  data: Uint8Array;
  timestamp: number; // mikrodetik
  duration: number;  // mikrodetik
  key: boolean;
}

export interface VideoTrackInfo {
  width: number;
  height: number;
  fps: number;
  description: Uint8Array; // avcC (konfigurasi H.264) dari encoder
}

export interface AudioTrackInfo {
  codec: 'aac' | 'opus';
  sampleRate: number;
  channels: number;
  bitrate: number;
  description?: Uint8Array; // AudioSpecificConfig (AAC) atau OpusHead (Opus)
}

// ---------- Penulis byte sederhana ----------
type Part = Uint8Array;
const enc = new TextEncoder();
const u8 = (n: number) => new Uint8Array([n & 255]);
const u16 = (n: number) => new Uint8Array([(n >> 8) & 255, n & 255]);
const u24 = (n: number) => new Uint8Array([(n >> 16) & 255, (n >> 8) & 255, n & 255]);
const u32 = (n: number) => new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const u64 = (n: number) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n)); return b; };
const str = (s: string) => enc.encode(s);
/** Banyak angka 32-bit sekaligus dalam satu array (untuk tabel besar). */
function u32s(nums: number[]) {
  const b = new Uint8Array(nums.length * 4);
  const dv = new DataView(b.buffer);
  nums.forEach((n, i) => dv.setUint32(i * 4, n));
  return b;
}
function u64s(nums: number[]) {
  const b = new Uint8Array(nums.length * 8);
  const dv = new DataView(b.buffer);
  nums.forEach((n, i) => dv.setBigUint64(i * 8, BigInt(n)));
  return b;
}
const zeros = (n: number) => new Uint8Array(n);

function concat(parts: Part[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** Box = [ukuran 4 byte][tipe 4 huruf][isi]. */
function box(type: string, ...parts: Part[]): Uint8Array {
  const body = concat(parts);
  return concat([u32(body.length + 8), str(type), body]);
}

/** FullBox = box + versi (1 byte) + flags (3 byte). */
function fullBox(type: string, version: number, flags: number, ...parts: Part[]) {
  return box(type, u8(version), u24(flags), ...parts);
}

const MATRIX = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000].map(u32);

// ---------- Tabel sampel (stbl) ----------
function sampleTables(samples: Sample[], timescale: number, offsets: number[], isVideo: boolean, sampleEntry: Uint8Array) {
  const toTs = (us: number) => Math.round((us * timescale) / 1e6);

  // stts: durasi tiap sampel, dikompres run-length (n sampel berdurasi sama).
  const runs: [number, number][] = [];
  for (const s of samples) {
    const d = Math.max(1, toTs(s.duration));
    const last = runs[runs.length - 1];
    if (last && last[1] === d) last[0]++;
    else runs.push([1, d]);
  }
  const stts = fullBox('stts', 0, 0, u32(runs.length), u32s(runs.flat()));

  // stss: nomor sampel yang keyframe (hanya video).
  const keys = samples.map((s, i) => (s.key ? i + 1 : 0)).filter(Boolean);
  const stss = isVideo ? fullBox('stss', 0, 0, u32(keys.length), u32s(keys)) : new Uint8Array();

  const stsz = fullBox('stsz', 0, 0, u32(0), u32(samples.length), u32s(samples.map((s) => s.data.length)));
  // Setiap sampel = satu "chunk", sehingga posisinya bisa ditulis satu per satu.
  const stsc = fullBox('stsc', 0, 0, u32(1), u32(1), u32(1), u32(1));
  const big = offsets.some((o) => o > 0xffffffff);
  const stco = big
    ? fullBox('co64', 0, 0, u32(offsets.length), u64s(offsets))
    : fullBox('stco', 0, 0, u32(offsets.length), u32s(offsets));
  const stsd = fullBox('stsd', 0, 0, u32(1), sampleEntry);
  return box('stbl', stsd, stts, stss, stsz, stsc, stco);
}

function videoSampleEntry(v: VideoTrackInfo) {
  return box('avc1',
    zeros(6), u16(1),                 // reserved, data_reference_index
    zeros(16),                        // pre_defined + reserved
    u16(v.width), u16(v.height),
    u32(0x00480000), u32(0x00480000), // resolusi 72 dpi
    u32(0), u16(1),                   // reserved, frame_count
    zeros(32),                        // compressorname
    u16(0x0018), u16(0xffff),         // depth, pre_defined
    box('avcC', v.description));
}

function descriptor(tag: number, ...parts: Part[]) {
  const body = concat(parts);
  return concat([u8(tag), u8(body.length), body]);
}

function aacConfig(a: AudioTrackInfo) {
  if (a.description?.length) return a.description;
  const freqs = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000];
  const fi = Math.max(0, freqs.indexOf(a.sampleRate));
  const v = (2 << 11) | (fi << 7) | (a.channels << 3); // AAC-LC
  return u16(v);
}

function audioSampleEntry(a: AudioTrackInfo) {
  const head = [zeros(6), u16(1), zeros(8), u16(a.channels), u16(16), u16(0), u16(0), u32(a.sampleRate * 65536)];
  if (a.codec === 'aac') {
    const esds = fullBox('esds', 0, 0,
      descriptor(0x03, u16(1), u8(0),
        descriptor(0x04, u8(0x40), u8(0x15), u24(0), u32(a.bitrate), u32(a.bitrate),
          descriptor(0x05, aacConfig(a))),
        descriptor(0x06, u8(0x02))));
    return box('mp4a', ...head, esds);
  }
  // Opus di MP4: kotak dOps (big-endian). PreSkip diambil dari OpusHead bila ada.
  let preSkip = 312;
  if (a.description && a.description.length >= 12) preSkip = a.description[10] | (a.description[11] << 8);
  const dOps = box('dOps', u8(0), u8(a.channels), u16(preSkip), u32(a.sampleRate), u16(0), u8(0));
  return box('Opus', ...head, dOps);
}

function trak(id: number, samples: Sample[], timescale: number, offsets: number[], kind: 'video' | 'audio',
  entry: Uint8Array, width: number, height: number) {
  const durTs = Math.round((samples.reduce((s, x) => s + x.duration, 0) * timescale) / 1e6);
  const durMs = Math.round(durTs * 1000 / timescale);
  const isVideo = kind === 'video';
  const tkhd = fullBox('tkhd', 0, 3, u32(0), u32(0), u32(id), u32(0), u32(durMs), zeros(8),
    u16(0), u16(0), u16(isVideo ? 0 : 0x0100), u16(0), ...MATRIX, u32(width * 65536), u32(height * 65536));
  const mdhd = fullBox('mdhd', 0, 0, u32(0), u32(0), u32(timescale), u32(durTs), u16(0x55c4), u16(0));
  const hdlr = fullBox('hdlr', 0, 0, u32(0), str(isVideo ? 'vide' : 'soun'), zeros(12),
    str(isVideo ? 'VideoHandler\0' : 'SoundHandler\0'));
  const mhd = isVideo ? fullBox('vmhd', 0, 1, zeros(8)) : fullBox('smhd', 0, 0, zeros(4));
  const dinf = box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1)));
  const stbl = sampleTables(samples, timescale, offsets, isVideo, entry);
  return box('trak', tkhd, box('mdia', mdhd, hdlr, box('minf', mhd, dinf, stbl)));
}

/** Gabungkan semua sampel menjadi satu file MP4. */
export function muxMp4(video: VideoTrackInfo, videoSamples: Sample[], audio: AudioTrackInfo | null, audioSamples: Sample[]): Blob {
  const VIDEO_TS = 90000;
  // Urutkan data di mdat berselang-seling menurut waktu (interleaving) agar pemutaran lancar.
  type Item = { s: Sample; track: 0 | 1; index: number };
  const items: Item[] = [
    ...videoSamples.map((s, index) => ({ s, track: 0 as const, index })),
    ...audioSamples.map((s, index) => ({ s, track: 1 as const, index })),
  ].sort((a, b) => a.s.timestamp - b.s.timestamp || a.track - b.track);

  const ftyp = box('ftyp', str('isom'), u32(0x200), str('isom'), str('iso2'), str('avc1'), str('mp41'));
  const mdatSize = items.reduce((s, it) => s + it.s.data.length, 0);
  const mdatHeader = mdatSize + 8 > 0xffffffff
    ? concat([u32(1), str('mdat'), u64(mdatSize + 16)])
    : concat([u32(mdatSize + 8), str('mdat')]);

  const vEntry = videoSampleEntry(video);
  const aEntry = audio ? audioSampleEntry(audio) : null;
  const durMs = Math.round(videoSamples.reduce((s, x) => s + x.duration, 0) / 1000);

  const buildMoov = (vOff: number[], aOff: number[]) => {
    const mvhd = fullBox('mvhd', 0, 0, u32(0), u32(0), u32(1000), u32(durMs), u32(0x00010000), u16(0x0100),
      zeros(10), ...MATRIX, zeros(24), u32(audio ? 3 : 2));
    const tracks = [trak(1, videoSamples, VIDEO_TS, vOff, 'video', vEntry, video.width, video.height)];
    if (audio && aEntry && audioSamples.length) tracks.push(trak(2, audioSamples, audio.sampleRate, aOff, 'audio', aEntry, 0, 0));
    return box('moov', mvhd, ...tracks);
  };

  // Ukuran moov tidak bergantung pada nilai offset (kecuali stco→co64), jadi hitung dua kali.
  const vOff = new Array(videoSamples.length).fill(0);
  const aOff = new Array(audioSamples.length).fill(0);
  let moov = buildMoov(vOff, aOff);
  for (let pass = 0; pass < 2; pass++) {
    let pos = ftyp.length + moov.length + mdatHeader.length;
    for (const it of items) {
      (it.track === 0 ? vOff : aOff)[it.index] = pos;
      pos += it.s.data.length;
    }
    const next = buildMoov(vOff, aOff);
    const same = next.length === moov.length;
    moov = next;
    if (same) break;
  }
  return new Blob([ftyp, moov, mdatHeader].concat(items.map((it) => it.s.data)) as BlobPart[], { type: 'video/mp4' });
}
