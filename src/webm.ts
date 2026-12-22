/**
 * Muxer WebM buatan sendiri (tanpa library).
 *
 * WebM memakai format EBML: setiap elemen = [ID][ukuran][isi], dan elemen bisa bersarang.
 *
 *   EBML header      : "ini file webm"
 *   Segment
 *     Info           : skala waktu (1 ms) dan durasi
 *     Tracks         : codec, resolusi, sample rate
 *     Cluster ...    : potongan video & audio (SimpleBlock), dikelompokkan per keyframe
 */
import type { Sample } from './mp4';

export interface WebmVideoInfo { codec: 'V_VP9' | 'V_VP8'; width: number; height: number; fps: number }
export interface WebmAudioInfo { sampleRate: number; channels: number; description?: Uint8Array }

type Part = Uint8Array;
const enc = new TextEncoder();

/** Ukuran EBML: bilangan panjang-variabel (vint). Pakai 8 byte agar sederhana. */
function vsize(n: number) {
  const b = new Uint8Array(8);
  b[0] = 0x01;
  let v = BigInt(n);
  for (let i = 7; i >= 1; i--) { b[i] = Number(v & 0xffn); v >>= 8n; }
  return b;
}

function idBytes(id: number) {
  const out: number[] = [];
  while (id > 0) { out.unshift(id & 255); id = Math.floor(id / 256); }
  return new Uint8Array(out);
}

function concat(parts: Part[]) {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

function el(id: number, ...parts: Part[]) {
  const body = concat(parts);
  return concat([idBytes(id), vsize(body.length), body]);
}

function uint(id: number, n: number) {
  const bytes: number[] = [];
  let v = BigInt(Math.round(n));
  do { bytes.unshift(Number(v & 0xffn)); v >>= 8n; } while (v > 0n);
  return el(id, new Uint8Array(bytes));
}

function float(id: number, n: number) {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setFloat64(0, n);
  return el(id, b);
}

const text = (id: number, s: string) => el(id, enc.encode(s));

/** Seperti el(), tetapi isinya tidak disalin (hemat memori untuk Cluster & Segment yang besar). */
function elParts(id: number, parts: Part[]): Part[] {
  const size = parts.reduce((s, p) => s + p.length, 0);
  return [idBytes(id), vsize(size), ...parts];
}

function opusHead(a: WebmAudioInfo) {
  if (a.description?.length) return a.description;
  const b = new Uint8Array(19);
  b.set(enc.encode('OpusHead'));
  const dv = new DataView(b.buffer);
  b[8] = 1; b[9] = a.channels;
  dv.setUint16(10, 312, true);
  dv.setUint32(12, a.sampleRate, true);
  return b;
}

export function muxWebm(video: WebmVideoInfo, videoSamples: Sample[], audio: WebmAudioInfo | null, audioSamples: Sample[]): Blob {
  const durationMs = videoSamples.reduce((s, x) => s + x.duration, 0) / 1000;

  const header = el(0x1a45dfa3,
    uint(0x4286, 1), uint(0x42f7, 1), uint(0x42f2, 4), uint(0x42f3, 8),
    text(0x4282, 'webm'), uint(0x4287, 4), uint(0x4285, 2));

  const info = el(0x1549a966,
    uint(0x2ad7b1, 1_000_000),          // TimecodeScale: 1 tick = 1 ms
    text(0x4d80, 'FrameLite'), text(0x5741, 'FrameLite'),
    float(0x4489, durationMs));

  const tracks: Part[] = [el(0xae,
    uint(0xd7, 1), uint(0x73c5, 1), uint(0x83, 1), text(0x86, video.codec),
    uint(0x23e383, Math.round(1e9 / video.fps)),          // DefaultDuration (ns)
    el(0xe0, uint(0xb0, video.width), uint(0xba, video.height)))];
  if (audio && audioSamples.length) {
    const head = opusHead(audio);
    const preSkip = head[10] | (head[11] << 8);
    tracks.push(el(0xae,
      uint(0xd7, 2), uint(0x73c5, 2), uint(0x83, 2), text(0x86, 'A_OPUS'),
      el(0x63a2, head),
      uint(0x56aa, Math.round((preSkip / 48000) * 1e9)),  // CodecDelay
      uint(0x56bb, 80_000_000),                           // SeekPreRoll
      el(0xe1, float(0xb5, audio.sampleRate), uint(0x9f, audio.channels))));
  }

  // Satukan semua blok menurut waktu, lalu potong menjadi Cluster di setiap keyframe video.
  type Block = { s: Sample; track: number };
  const blocks: Block[] = [
    ...videoSamples.map((s) => ({ s, track: 1 })),
    ...audioSamples.map((s) => ({ s, track: 2 })),
  ].sort((a, b) => a.s.timestamp - b.s.timestamp || a.track - b.track);

  const clusters: Part[] = [];
  let current: Part[] = [];
  let clusterTime = 0;
  const flush = () => {
    if (current.length) for (const p of elParts(0x1f43b675, [uint(0xe7, clusterTime)].concat(current))) clusters.push(p);
    current = [];
  };
  for (const b of blocks) {
    const ms = Math.round(b.s.timestamp / 1000);
    const startNew = (b.track === 1 && b.s.key) || ms - clusterTime > 30000 || current.length === 0;
    if (startNew) { flush(); clusterTime = ms; }
    const head = new Uint8Array(4);
    head[0] = 0x80 | b.track;                          // nomor track (vint 1 byte)
    new DataView(head.buffer).setInt16(1, ms - clusterTime);
    head[3] = b.s.key ? 0x80 : 0x00;                   // flag keyframe
    for (const p of elParts(0xa3, [head, b.s.data])) current.push(p); // SimpleBlock
  }
  flush();

  const segment = elParts(0x18538067, [info, el(0x1654ae6b, ...tracks)].concat(clusters));
  return new Blob([header].concat(segment) as BlobPart[], { type: 'video/webm' });
}
