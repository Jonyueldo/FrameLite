/**
 * Mesin pemrosesan FrameLite — TANPA library eksternal.
 *
 * Hanya memakai API bawaan browser:
 *  - <video> + requestVideoFrameCallback : men-decode video & memberi waktu (timestamp) tiap frame
 *  - WebGL2 (renderer.ts)                : resize bicubic, interpolasi frame, penajaman
 *  - WebCodecs VideoEncoder/AudioEncoder : kompresi H.264 / VP9 / AAC / Opus dengan bitrate target
 *  - Web Audio decodeAudioData           : membaca audio asli
 *  - Muxer buatan sendiri (mp4.ts, webm.ts) : membungkus hasil encode menjadi file
 *
 * Kenapa tidak MediaRecorder lagi? MediaRecorder merekam "waktu nyata": kalau komputer
 * telat menggambar, frame hilang, dan FPS hasil tidak pernah lebih tinggi dari FPS sumber.
 * Dengan WebCodecs setiap frame output diberi timestamp tepat (i / FPS), jadi 60 atau
 * 120 FPS benar-benar menghasilkan 60 atau 120 frame per detik.
 */
import { FrameRenderer } from './renderer';
import { muxMp4, type Sample } from './mp4';
import { muxWebm } from './webm';
import type { OutputFormat, Settings } from './types';

export interface ConversionStats {
  width: number;
  height: number;
  fps: number;
  sourceWidth: number;
  sourceHeight: number;
  sourceFps: number;
  outputFrames: number;
  interpolatedFrames: number;
  videoCodec: string;
  audioCodec: string | null;
}

export interface ConversionResult {
  blob: Blob;
  extension: string;
  mimeType: string;
  stats: ConversionStats;
}

// ------------------------------------------------------------------
// 1. Memilih codec
// ------------------------------------------------------------------

/** Level H.264 menentukan resolusi × FPS maksimum. Pilih level terkecil yang cukup. */
function h264Level(width: number, height: number, fps: number): number[] {
  const frameMbs = Math.ceil(width / 16) * Math.ceil(height / 16);
  const mbps = frameMbs * fps;
  // [kode level, maks macroblock per detik, maks macroblock per frame]
  const levels: [number, number, number][] = [
    [0x1e, 40500, 1620], [0x1f, 108000, 3600], [0x20, 216000, 5120], [0x28, 245760, 8192],
    [0x2a, 522240, 8704], [0x32, 589824, 22080], [0x33, 983040, 36864], [0x34, 2073600, 36864],
    [0x3c, 4177920, 139264], [0x3d, 8355840, 139264], [0x3e, 16711680, 139264],
  ];
  return levels.filter(([, maxMbps, maxFs]) => mbps <= maxMbps && frameMbs <= maxFs).map(([code]) => code);
}

function hex2(n: number) { return n.toString(16).toUpperCase().padStart(2, '0'); }

function videoCandidates(format: OutputFormat, width: number, height: number, fps: number): string[] {
  if (format === 'webm') return ['vp09.00.51.08', 'vp09.00.41.08', 'vp09.00.31.08', 'vp8'];
  const levels = h264Level(width, height, fps);
  const out: string[] = [];
  for (const level of levels) {
    for (const profile of ['6400', '4D00', '42E0']) out.push(`avc1.${profile}${hex2(level)}`);
  }
  return out;
}

async function pickVideoConfig(settings: Settings): Promise<VideoEncoderConfig | null> {
  for (const codec of videoCandidates(settings.format, settings.width, settings.height, settings.fps)) {
    const config: VideoEncoderConfig = {
      codec,
      width: settings.width,
      height: settings.height,
      bitrate: Math.round(settings.bitrate * 1_000_000),
      framerate: settings.fps,
      latencyMode: 'quality',
      ...(codec.startsWith('avc1') ? { avc: { format: 'avc' as const } } : {}),
    };
    try {
      const res = await VideoEncoder.isConfigSupported(config);
      if (res.supported) return res.config ?? config;
    } catch { /* coba kandidat berikutnya */ }
  }
  return null;
}

async function pickAudioConfig(format: OutputFormat, sampleRate: number, channels: number, kbps: number) {
  const codecs = format === 'mp4' ? ['mp4a.40.2', 'opus'] : ['opus'];
  for (const codec of codecs) {
    for (const bitrate of [kbps * 1000, 192_000, 128_000]) {
      const config: AudioEncoderConfig = { codec, sampleRate, numberOfChannels: channels, bitrate };
      try {
        const res = await AudioEncoder.isConfigSupported(config);
        if (res.supported) return config;
      } catch { /* lanjut */ }
    }
  }
  return null;
}

/** Cek apakah browser bisa membuat MP4 / WebM (dipakai untuk menonaktifkan pilihan di UI). */
export async function detectFormatSupport(): Promise<Record<OutputFormat, boolean>> {
  if (typeof VideoEncoder === 'undefined') return { mp4: false, webm: false };
  const base = { width: 1280, height: 720, fps: 30, bitrate: 4, audioBitrate: 128, preset: 'custom', fpsBoost: false, enhance: false } as const;
  const [mp4, webm] = await Promise.all([
    pickVideoConfig({ ...base, format: 'mp4' }),
    pickVideoConfig({ ...base, format: 'webm' }),
  ]);
  return { mp4: !!mp4, webm: !!webm };
}

// ------------------------------------------------------------------
// 2. Utilitas
// ------------------------------------------------------------------

function abortError() {
  return new DOMException('Proses dibatalkan.', 'AbortError');
}

/** Tunggu salah satu event media, gagal bila error atau dibatalkan. */
function waitForEvent(target: HTMLMediaElement, event: string, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      target.removeEventListener(event, onEvent);
      target.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };
    const onEvent = () => { cleanup(); resolve(); };
    const onError = () => {
      cleanup();
      reject(new Error('Browser tidak bisa membaca video ini. Codec-nya kemungkinan tidak didukung — coba file MP4 (H.264 + AAC).'));
    };
    const onAbort = () => { cleanup(); reject(abortError()); };
    if (signal?.aborted) return onAbort();
    target.addEventListener(event, onEvent, { once: true });
    target.addEventListener('error', onError, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Beberapa file (mis. WebM hasil rekaman) melaporkan durasi Infinity. Paksa browser menghitungnya. */
async function resolveDuration(video: HTMLVideoElement, signal?: AbortSignal): Promise<number> {
  if (Number.isFinite(video.duration) && video.duration > 0) return video.duration;
  video.currentTime = Number.MAX_SAFE_INTEGER;
  await waitForEvent(video, 'seeked', signal);
  const duration = video.duration;
  video.currentTime = 0;
  await waitForEvent(video, 'seeked', signal);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('Durasi video tidak bisa dibaca.');
  return duration;
}

function copyChunk(chunk: EncodedVideoChunk | EncodedAudioChunk): Uint8Array {
  const data = new Uint8Array(chunk.byteLength);
  chunk.copyTo(data);
  return data;
}

/** Baca seluruh audio file (sudah di-resample ke 48 kHz). null bila file tidak punya audio. */
async function decodeAudio(file: File): Promise<AudioBuffer | null> {
  try {
    const ctx = new OfflineAudioContext(2, 1, 48000);
    return await ctx.decodeAudioData(await file.arrayBuffer());
  } catch {
    return null;
  }
}

/** Kompres audio: AudioBuffer → potongan 100 ms → AudioEncoder. */
async function encodeAudio(buffer: AudioBuffer, config: AudioEncoderConfig, maxSeconds: number, signal?: AbortSignal) {
  const samples: Sample[] = [];
  let description: Uint8Array | undefined;
  let failure: Error | null = null;
  const encoder = new AudioEncoder({
    output: (chunk, meta) => {
      if (meta?.decoderConfig?.description && !description) {
        description = new Uint8Array(meta.decoderConfig.description as ArrayBuffer);
      }
      samples.push({
        data: copyChunk(chunk),
        timestamp: chunk.timestamp,
        duration: chunk.duration ?? 0,
        key: true,
      });
    },
    error: (e) => { failure = new Error('Encoder audio gagal: ' + e.message); },
  });
  encoder.configure(config);
  const channels = config.numberOfChannels;
  const sr = buffer.sampleRate;
  const total = Math.min(buffer.length, Math.floor(maxSeconds * sr));
  const step = Math.round(sr / 10);
  for (let start = 0; start < total; start += step) {
    if (signal?.aborted) { encoder.close(); throw abortError(); }
    if (failure) throw failure;
    const n = Math.min(step, total - start);
    const planar = new Float32Array(n * channels);
    for (let c = 0; c < channels; c++) {
      planar.set(buffer.getChannelData(Math.min(c, buffer.numberOfChannels - 1)).subarray(start, start + n), c * n);
    }
    const data = new AudioData({
      format: 'f32-planar', sampleRate: sr, numberOfFrames: n, numberOfChannels: channels,
      timestamp: Math.round((start / sr) * 1e6), data: planar,
    });
    encoder.encode(data);
    data.close();
    if (encoder.encodeQueueSize > 20) await new Promise((r) => setTimeout(r, 0));
  }
  await encoder.flush();
  encoder.close();
  if (failure) throw failure;
  // Isi durasi yang kosong dari jarak antar timestamp.
  samples.forEach((s, i) => {
    if (!s.duration) s.duration = (samples[i + 1]?.timestamp ?? s.timestamp + 20000) - s.timestamp;
  });
  return { samples, description };
}

// ------------------------------------------------------------------
// 3. Proses utama
// ------------------------------------------------------------------

export async function convertVideo(
  file: File,
  settings: Settings,
  onProgress: (progress: number) => void,
  signal?: AbortSignal,
): Promise<ConversionResult> {
  if (typeof VideoEncoder === 'undefined' || typeof AudioEncoder === 'undefined') {
    throw new Error('Browser ini belum mendukung WebCodecs. Gunakan Chrome atau Edge versi terbaru.');
  }
  const { width: W, height: H, fps } = settings;
  const videoConfig = await pickVideoConfig(settings);
  if (!videoConfig) {
    throw new Error(`Browser ini tidak bisa meng-encode ${settings.format.toUpperCase()} ${W}×${H} @ ${fps} FPS. Turunkan resolusi/FPS atau pilih format lain.`);
  }

  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.src = url;
  video.muted = true;          // suara diambil terpisah lewat decodeAudioData
  video.preload = 'auto';
  video.playsInline = true;

  let videoEncoder: VideoEncoder | null = null;
  let stopped = false;

  try {
    if (video.readyState < HTMLMediaElement.HAVE_METADATA) await waitForEvent(video, 'loadedmetadata', signal);
    const duration = await resolveDuration(video, signal);
    const srcW = video.videoWidth;
    const srcH = video.videoHeight;
    if (!srcW || !srcH) throw new Error('File ini tidak berisi track video yang bisa dibaca.');
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) await waitForEvent(video, 'loadeddata', signal);

    // --- Encoder video: setiap frame terkompresi disimpan sebagai sampel ---
    const videoSamples: Sample[] = [];
    let avcDescription: Uint8Array | null = null;
    let encodeError: Error | null = null;
    videoEncoder = new VideoEncoder({
      output: (chunk, meta) => {
        if (meta?.decoderConfig?.description && !avcDescription) {
          avcDescription = new Uint8Array(meta.decoderConfig.description as ArrayBuffer);
        }
        videoSamples.push({ data: copyChunk(chunk), timestamp: chunk.timestamp, duration: chunk.duration ?? Math.round(1e6 / fps), key: chunk.type === 'key' });
      },
      error: (e) => { encodeError = new Error('Encoder video gagal: ' + e.message); },
    });
    videoEncoder.configure(videoConfig);

    const renderer = new FrameRenderer(W, H, srcW, srcH, settings.enhance);
    const totalFrames = Math.max(1, Math.round(duration * fps));
    const frameUs = 1e6 / fps;
    const keyEvery = Math.max(1, Math.round(fps * 2)); // keyframe tiap 2 detik
    let outIndex = 0;
    let interpolated = 0;
    let lastTs: number | null = null;
    const intervals: number[] = [];

    /** Tunggu sampai antrean encoder pendek, supaya memori tidak menumpuk. */
    const waitEncoder = async () => {
      while (videoEncoder!.encodeQueueSize > 4) {
        if (encodeError) throw encodeError;
        if (signal?.aborted) throw abortError();
        await new Promise((r) => setTimeout(r, 4));
      }
    };

    /** Encode satu frame output bernomor i (timestamp tepat i / FPS). */
    const emit = async (mix: number) => {
      await waitEncoder();
      renderer.render(mix);
      const frame = new VideoFrame(renderer.canvas, {
        timestamp: Math.round(outIndex * frameUs),
        duration: Math.round(frameUs),
      });
      videoEncoder!.encode(frame, { keyFrame: outIndex % keyEvery === 0 });
      frame.close();
      if (mix > 0 && mix < 1) interpolated++;
      outIndex++;
      onProgress(0.95 * (outIndex / totalFrames));
    };

    /**
     * Proses satu frame sumber (ts dalam detik).
     * Semua frame output yang waktunya jatuh sebelum ts dibuat dari frame sebelumnya (prev)
     * dan frame ini (next). Bila FPS target lebih tinggi dari sumber dan FPS Boost aktif,
     * frame di antaranya adalah campuran prev & next sesuai posisi waktunya.
     */
    const processSourceFrame = async (source: VideoFrame, ts: number) => {
      renderer.pushFrame(source);
      source.close();
      if (lastTs === null) lastTs = ts;
      const gap = ts - lastTs;
      if (gap > 0) intervals.push(gap);
      const sourceSlower = gap > 1.05 / fps; // sumber punya frame lebih jarang dari target
      while (outIndex < totalFrames && outIndex / fps < ts) {
        const t = outIndex / fps;
        let mix = 0;
        if (settings.fpsBoost && sourceSlower && t > lastTs) mix = (t - lastTs) / gap;
        await emit(mix);
      }
      lastTs = ts;
    };

    // --- Putar video (tanpa suara) dan tangkap setiap frame-nya ---
    // Penangkap (callback) hanya menyalin frame ke antrean; pemrosesan berjalan terpisah.
    // Bila antrean penuh, video dijeda sampai pemroses mengejar.
    const pending: { frame: VideoFrame; ts: number }[] = [];
    let ended = false;
    let wake: (() => void) | null = null;
    const notify = () => { wake?.(); wake = null; };
    let lastPresented = -1;

    const onFrame = (_now: number, meta: VideoFrameCallbackMetadata) => {
      if (stopped) return;
      // Frame terlewat? Pelankan pemutaran agar semua frame sumber tertangkap.
      if (lastPresented >= 0 && meta.presentedFrames - lastPresented > 1 && video.playbackRate > 0.25) {
        video.playbackRate = video.playbackRate / 2;
      }
      lastPresented = meta.presentedFrames;
      pending.push({ frame: new VideoFrame(video, { timestamp: Math.round(meta.mediaTime * 1e6) }), ts: meta.mediaTime });
      if (pending.length >= 3) video.pause();
      video.requestVideoFrameCallback(onFrame);
      notify();
    };
    video.requestVideoFrameCallback(onFrame);
    const endedPromise = waitForEvent(video, 'ended', signal).then(() => { ended = true; notify(); });
    endedPromise.catch(() => notify());

    try {
      await video.play();
    } catch {
      throw new Error('Video tidak bisa diputar oleh browser. Codec-nya kemungkinan tidak didukung.');
    }

    let endedAt = 0;
    for (;;) {
      if (signal?.aborted) throw abortError();
      if (encodeError) throw encodeError;
      const item = pending.shift();
      if (item) {
        await processSourceFrame(item.frame, item.ts);
        if (video.paused && !ended && pending.length < 2) video.play().catch(() => {});
        continue;
      }
      if (ended) {
        // Tunggu sebentar kalau-kalau callback frame terakhir masih datang.
        if (!endedAt) endedAt = performance.now();
        if (performance.now() - endedAt > 100) break;
        await new Promise((r) => setTimeout(r, 10));
        continue;
      }
      if (video.paused && pending.length === 0) video.play().catch(() => {});
      await Promise.race([new Promise<void>((r) => { wake = r; }), new Promise((r) => setTimeout(r, 200)), endedPromise]);
    }
    stopped = true;
    pending.forEach((p) => p.frame.close());
    if (lastTs === null) throw new Error('Tidak ada frame video yang terbaca.');
    while (outIndex < totalFrames) await emit(1); // sisa durasi: tahan frame terakhir

    await videoEncoder.flush();
    if (encodeError) throw encodeError;
    videoEncoder.close();
    videoEncoder = null;

    // --- Audio ---
    onProgress(0.96);
    let audioSamples: Sample[] = [];
    let audioInfo: { codec: 'aac' | 'opus'; sampleRate: number; channels: number; bitrate: number; description?: Uint8Array } | null = null;
    const audioBuffer = await decodeAudio(file);
    if (signal?.aborted) throw abortError();
    if (audioBuffer) {
      const channels = Math.min(2, audioBuffer.numberOfChannels);
      const audioConfig = await pickAudioConfig(settings.format, audioBuffer.sampleRate, channels, settings.audioBitrate);
      if (audioConfig) {
        const res = await encodeAudio(audioBuffer, audioConfig, duration, signal);
        audioSamples = res.samples;
        audioInfo = {
          codec: audioConfig.codec === 'opus' ? 'opus' : 'aac',
          sampleRate: audioConfig.sampleRate, channels, bitrate: audioConfig.bitrate ?? 128000,
          description: res.description,
        };
      }
    }

    // --- Bungkus menjadi file ---
    onProgress(0.99);
    let blob: Blob;
    if (settings.format === 'mp4') {
      if (!avcDescription) throw new Error('Encoder H.264 tidak memberi konfigurasi (avcC).');
      blob = muxMp4({ width: W, height: H, fps, description: avcDescription }, videoSamples, audioInfo, audioSamples);
    } else {
      blob = muxWebm(
        { codec: videoConfig.codec.startsWith('vp8') ? 'V_VP8' : 'V_VP9', width: W, height: H, fps },
        videoSamples,
        audioInfo ? { sampleRate: audioInfo.sampleRate, channels: audioInfo.channels, description: audioInfo.description } : null,
        audioSamples,
      );
    }
    if (blob.size === 0) throw new Error('File hasil kosong. Coba format atau pengaturan lain.');

    intervals.sort((a, b) => a - b);
    const median = intervals.length ? intervals[Math.floor(intervals.length / 2)] : 0;
    onProgress(1);
    return {
      blob,
      extension: settings.format,
      mimeType: blob.type,
      stats: {
        width: W, height: H, fps,
        sourceWidth: srcW, sourceHeight: srcH,
        sourceFps: median ? Math.round(1 / median) : 0,
        outputFrames: outIndex,
        interpolatedFrames: interpolated,
        videoCodec: videoConfig.codec,
        audioCodec: audioInfo?.codec ?? null,
      },
    };
  } finally {
    stopped = true;
    if (videoEncoder && videoEncoder.state !== 'closed') videoEncoder.close();
    video.pause();
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds)) return '—';
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${String(secs).padStart(2, '0')}`;
}
