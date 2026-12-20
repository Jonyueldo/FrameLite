/**
 * Mesin kompresi VideoBoost — TANPA library eksternal.
 *
 * Hanya memakai API bawaan browser:
 *  - <video>              : membaca & men-decode video sumber
 *  - <canvas> 2D          : mengubah resolusi (scale + letterbox)
 *  - canvas.captureStream : mengambil frame canvas pada FPS tertentu
 *  - Web Audio API        : mengambil audio asli tanpa memutarnya ke speaker
 *  - MediaRecorder        : meng-encode ulang video+audio dengan bitrate target
 *
 * Konsekuensi: proses berjalan real-time (video 1 menit ≈ 1 menit proses).
 */
import type { OutputFormat, Settings } from './types';

const MIME_CANDIDATES: Record<OutputFormat, string[]> = {
  // MP4 selalu H.264 (paling kompatibel). Audio AAC diutamakan, Opus sebagai cadangan
  // (Chrome di Linux tidak punya encoder AAC). Sengaja TIDAK memakai 'video/mp4' polos
  // karena Chrome bisa mengisinya dengan VP9 yang kurang kompatibel.
  mp4: [
    'video/mp4;codecs=avc1.640028,mp4a.40.2',
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4;codecs=avc1,mp4a',
    'video/mp4;codecs=avc1.640028,opus',
    'video/mp4;codecs=avc1,opus',
  ],
  webm: [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ],
};

/** Cari mimeType pertama yang didukung MediaRecorder untuk format ini. */
export function pickMimeType(format: OutputFormat): string | null {
  if (typeof MediaRecorder === 'undefined') return null;
  return MIME_CANDIDATES[format].find((type) => MediaRecorder.isTypeSupported(type)) ?? null;
}

export function isFormatSupported(format: OutputFormat): boolean {
  return pickMimeType(format) !== null;
}

export interface ConversionResult {
  blob: Blob;
  extension: string;
  mimeType: string;
}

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

export async function convertVideo(
  file: File,
  settings: Settings,
  onProgress: (progress: number) => void,
  signal?: AbortSignal,
): Promise<ConversionResult> {
  if (typeof MediaRecorder === 'undefined' || !('captureStream' in HTMLCanvasElement.prototype)) {
    throw new Error('Browser ini belum mendukung MediaRecorder/captureStream. Gunakan Chrome atau Edge versi terbaru.');
  }
  const mimeType = pickMimeType(settings.format);
  if (!mimeType) {
    throw new Error(`Browser ini tidak bisa menghasilkan ${settings.format.toUpperCase()}. Pilih format lain.`);
  }

  // AudioContext dibuat paling awal, selagi masih dalam "user gesture" klik tombol.
  const audioCtx = new AudioContext();
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.src = url;
  video.preload = 'auto';
  video.playsInline = true;

  const canvas = document.createElement('canvas');
  canvas.width = settings.width;
  canvas.height = settings.height;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('Canvas 2D tidak tersedia di browser ini.');

  let stream: MediaStream | null = null;
  let recorder: MediaRecorder | null = null;
  let running = false;

  try {
    if (video.readyState < HTMLMediaElement.HAVE_METADATA) await waitForEvent(video, 'loadedmetadata', signal);
    const duration = await resolveDuration(video, signal);
    if (!video.videoWidth || !video.videoHeight) throw new Error('File ini tidak berisi track video yang bisa dibaca.');

    // --- Audio: elemen video -> Web Audio -> MediaStream (tidak keluar ke speaker) ---
    await audioCtx.resume();
    const source = audioCtx.createMediaElementSource(video);
    const audioDest = audioCtx.createMediaStreamDestination();
    source.connect(audioDest);

    // --- Video: gambar setiap frame ke canvas dengan fit "contain" ---
    const W = canvas.width;
    const H = canvas.height;
    const scale = Math.min(W / video.videoWidth, H / video.videoHeight);
    const dw = Math.round(video.videoWidth * scale);
    const dh = Math.round(video.videoHeight * scale);
    const dx = Math.round((W - dw) / 2);
    const dy = Math.round((H - dh) / 2);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    const draw = () => {
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, W, H);
      ctx.drawImage(video, dx, dy, dw, dh);
      onProgress(Math.max(0, Math.min(1, video.currentTime / duration)));
    };

    stream = new MediaStream([
      ...canvas.captureStream(settings.fps).getVideoTracks(),
      ...audioDest.stream.getAudioTracks(),
    ]);

    const chunks: Blob[] = [];
    recorder = new MediaRecorder(stream, {
      mimeType,
      videoBitsPerSecond: Math.round(settings.bitrate * 1_000_000),
      audioBitsPerSecond: Math.round(settings.audioBitrate * 1_000),
    });
    recorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };
    const recorderStopped = new Promise<void>((resolve, reject) => {
      recorder!.onstop = () => resolve();
      recorder!.onerror = () => reject(new Error('Encoder browser gagal. Coba turunkan resolusi/FPS atau pilih format lain.'));
    });

    // Loop gambar: per frame video bila tersedia, jika tidak per frame layar.
    running = true;
    const hasVFC = 'requestVideoFrameCallback' in video;
    const loop = () => {
      if (!running) return;
      draw();
      if (hasVFC) video.requestVideoFrameCallback(loop);
      else requestAnimationFrame(loop);
    };

    draw(); // frame pertama
    recorder.start(1000);
    const ended = waitForEvent(video, 'ended', signal);
    try {
      await video.play();
    } catch (e) {
      throw new Error(e instanceof DOMException && e.name === 'NotAllowedError'
        ? 'Browser memblokir pemutaran video. Klik tombol proses sekali lagi.'
        : 'Video tidak bisa diputar oleh browser. Codec-nya kemungkinan tidak didukung.');
    }
    loop();
    await ended;

    running = false;
    draw(); // pastikan frame terakhir ikut
    recorder.stop();
    await recorderStopped;

    const blob = new Blob(chunks, { type: mimeType.split(';')[0] });
    if (blob.size === 0) throw new Error('File hasil kosong. Coba format atau pengaturan lain.');
    onProgress(1);
    return { blob, extension: settings.format, mimeType: blob.type };
  } finally {
    running = false;
    if (recorder && recorder.state !== 'inactive') recorder.stop();
    stream?.getTracks().forEach((track) => track.stop());
    video.pause();
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
    audioCtx.close().catch(() => {});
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
