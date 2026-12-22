import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownToLine, Check, ChevronDown, Clapperboard, FileVideo, Film,
  Gauge, Image as ImageIcon, LoaderCircle, LockKeyhole, Menu, Play,
  Settings2, ShieldCheck, Sparkles, UploadCloud, Video, X, Zap,
} from 'lucide-react';
import { convertVideo, detectFormatSupport, formatBytes, formatDuration, type ConversionStats } from './format';
import type { OutputFormat, Preset, Settings } from './types';


const initialSettings: Settings = {
  preset: 'tiktok',
  format: 'mp4',
  width: 1080,
  height: 1920,
  fps: 30,
  bitrate: 8,
  audioBitrate: 192,
  fpsBoost: true,
  enhance: true,
};

const presets: { id: Preset; title: string; subtitle: string; settings: Partial<Settings> }[] = [
  { id: 'tiktok', title: 'TikTok HD', subtitle: 'Vertikal 1080p', settings: { width: 1080, height: 1920, fps: 30, bitrate: 8, format: 'mp4' } },
  { id: 'instagram', title: 'Instagram Reels', subtitle: 'Vertikal 1080p', settings: { width: 1080, height: 1920, fps: 30, bitrate: 8, format: 'mp4' } },
  { id: 'youtube', title: 'YouTube HD', subtitle: 'Landscape 1080p', settings: { width: 1920, height: 1080, fps: 60, bitrate: 12, format: 'mp4' } },
];

function App() {
  const [file, setFile] = useState<File | null>(null);
  const [settings, setSettings] = useState<Settings>(initialSettings);
  const [dragging, setDragging] = useState(false);
  const [progress, setProgress] = useState(0);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ url: string; name: string; size: number; originalSize: number; stats: ConversionStats } | null>(null);
  const [error, setError] = useState('');
  const [duration, setDuration] = useState(0);
  const [videoSize, setVideoSize] = useState<{ width: number; height: number } | null>(null);
  const [activeTab, setActiveTab] = useState<'compress' | 'convert'>('compress');
  const [mobileMenu, setMobileMenu] = useState(false);
  const [webpUrl, setWebpUrl] = useState('');
  const [previewUrl, setPreviewUrl] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const [formatSupport, setFormatSupport] = useState<Record<OutputFormat, boolean>>({ mp4: true, webm: true });

  /** Pakai MP4 bila browser bisa membuatnya, jika tidak jatuh ke WebM. */
  const resolveFormat = (format: OutputFormat): OutputFormat => (formatSupport[format] ? format : 'webm');

  // Cek sekali saat halaman dibuka: codec apa yang bisa di-encode browser ini.
  useEffect(() => {
    detectFormatSupport().then((support) => {
      setFormatSupport(support);
      setSettings((current) => ({ ...current, format: support[current.format] ? current.format : 'webm' }));
    });
  }, []);

  const estimatedSize = useMemo(() => {
    if (!duration) return null;
    return (settings.bitrate * 1_000_000 + settings.audioBitrate * 1_000) * duration / 8;
  }, [duration, settings.bitrate, settings.audioBitrate]);

  useEffect(() => {
    if (!file) {
      setPreviewUrl('');
      return;
    }
    const url = URL.createObjectURL(file);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  useEffect(() => () => {
    if (result?.url) URL.revokeObjectURL(result.url);
    if (webpUrl) URL.revokeObjectURL(webpUrl);
  }, [result?.url, webpUrl]);

  function acceptFile(next: File | undefined) {
    if (!next) return;
    if (!next.type.startsWith('video/') && !/\.(mp4|mov|mkv|webm|m4v|avi)$/i.test(next.name)) {
      setError('Pilih file video seperti MP4, MOV, MKV, atau WebM.');
      return;
    }
    if (busy) return;
    setError('');
    setFile(next);
    setResult((old) => {
      if (old?.url) URL.revokeObjectURL(old.url);
      return null;
    });
    setWebpUrl((old) => {
      if (old) URL.revokeObjectURL(old);
      return '';
    });
    setProgress(0);
    setDuration(0);
    setVideoSize(null);
  }

  function updatePreset(preset: Preset) {
    const selected = presets.find((item) => item.id === preset);
    setSettings((current) => {
      const next = { ...current, preset, ...(selected?.settings ?? {}) };
      return { ...next, format: resolveFormat(next.format) };
    });
  }

  async function startConversion() {
    if (!file || busy) return;
    setBusy(true);
    setError('');
    setProgress(0);
    setResult((old) => {
      if (old?.url) URL.revokeObjectURL(old.url);
      return null;
    });
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const converted = await convertVideo(file, settings, setProgress, controller.signal);
      const url = URL.createObjectURL(converted.blob);
      const base = file.name.replace(/\.[^.]+$/, '');
      setResult({
        url,
        name: `${base}-framelite.${converted.extension}`,
        size: converted.blob.size,
        originalSize: file.size,
        stats: converted.stats,
      });
      setProgress(1);
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') {
        setProgress(0);
      } else {
        setError(e instanceof Error ? e.message : 'Terjadi kesalahan saat memproses video.');
      }
    } finally {
      abortRef.current = null;
      setBusy(false);
    }
  }

  function cancelConversion() {
    abortRef.current?.abort();
  }

  function downloadResult() {
    if (!result) return;
    const a = document.createElement('a');
    a.href = result.url;
    a.download = result.name;
    a.click();
  }

  function exportCurrentFrame() {
    const video = videoRef.current;
    if (!video || !video.videoWidth) {
      setError('Putar atau muat video terlebih dahulu untuk mengambil frame.');
      return;
    }
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(video, 0, 0);
    canvas.toBlob((blob) => {
      if (!blob) {
        setError('Gagal membuat gambar WebP.');
        return;
      }
      const url = URL.createObjectURL(blob);
      setWebpUrl((old) => {
        if (old) URL.revokeObjectURL(old);
        return url;
      });
      setError('');
    }, 'image/webp', 0.92);
  }

  const sizeChange = result && result.originalSize > 0
    ? (result.size / result.originalSize - 1) * 100
    : 0;

  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href="#" aria-label="FrameLite beranda">
          <span className="brand-mark"><Clapperboard size={21} /></span>
          <span>Frame<span className="brand-accent">Lite</span></span>
          <span className="version">BETA</span>
        </a>
        <nav className={`nav-links ${mobileMenu ? 'nav-open' : ''}`}>
          <a href="#tools" onClick={() => setMobileMenu(false)}>Tools</a>
          <a href="#how" onClick={() => setMobileMenu(false)}>Cara kerja</a>
          <a href="#privacy" onClick={() => setMobileMenu(false)}>Privasi</a>
        </nav>
        <div className="topbar-right">
          <span className="local-pill"><span className="status-dot" /> Proses lokal</span>
          <button className="icon-button mobile-toggle" onClick={() => setMobileMenu(!mobileMenu)} aria-label="Buka menu">
            {mobileMenu ? <X size={20} /> : <Menu size={20} />}
          </button>
        </div>
      </header>

      <main>
        <section className="hero">
          <div className="hero-copy">
            <div className="eyebrow"><Sparkles size={14} /> VIDEO TOOLKIT GENERASI BARU</div>
            <h1>Video lebih ringan.<br /><span>Kualitas tetap terjaga.</span></h1>
            <p>Kompres dan konversi video langsung dari browser. Tanpa upload ke server, tanpa instal aplikasi tambahan.</p>
            <div className="hero-points">
              <span><ShieldCheck size={16} /> File tetap di perangkat</span>
              <span><Zap size={16} /> Tanpa library eksternal untuk kompresi</span>
            </div>
          </div>
          <div className="hero-art" aria-hidden="true">
            <div className="orbit orbit-one" /><div className="orbit orbit-two" />
            <div className="hero-video-card"><Film size={54} strokeWidth={1.2} /><span>1080p</span></div>
            <div className="floating-chip chip-top"><Gauge size={15} /> 60 FPS</div>
            <div className="floating-chip chip-bottom"><Zap size={15} /> Smart encode</div>
          </div>
        </section>

        <section className="workspace" id="tools">
          <div className="workspace-heading">
            <div><div className="section-kicker">WORKSPACE</div><h2>Mulai olah video</h2></div>
            <span className="secure-label"><LockKeyhole size={14} /> Pemrosesan di browser</span>
          </div>

          <div className="tool-tabs">
            <button className={activeTab === 'compress' ? 'tab active' : 'tab'} onClick={() => setActiveTab('compress')}><Gauge size={17} /> Kompres video</button>
            <button className={activeTab === 'convert' ? 'tab active' : 'tab'} onClick={() => setActiveTab('convert')}><FileVideo size={17} /> Konversi format</button>
          </div>

          <div className="workspace-grid">
            <div className="main-panel">
              {!file ? (
                <div
                  className={`dropzone ${dragging ? 'dragging' : ''}`}
                  onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
                  onDragLeave={() => setDragging(false)}
                  onDrop={(e) => { e.preventDefault(); setDragging(false); acceptFile(e.dataTransfer.files[0]); }}
                  onClick={() => fileInput.current?.click()}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') fileInput.current?.click(); }}
                >
                  <input ref={fileInput} type="file" accept="video/*,.mkv,.avi,.m4v" hidden onChange={(e) => acceptFile(e.target.files?.[0])} />
                  <div className="upload-icon"><UploadCloud size={29} /></div>
                  <h3>Tarik & letakkan video di sini</h3>
                  <p>atau pilih file dari perangkat kamu</p>
                  <button className="primary-button browse-button" type="button" onClick={(e) => { e.stopPropagation(); fileInput.current?.click(); }}>Pilih video <ArrowDownToLine size={16} /></button>
                  <div className="file-types"><span>MP4</span><span>MOV</span><span>MKV</span><span>WEBM</span><span>AVI*</span></div>
                  <small>*File bisa diproses selama browser mampu memutarnya (tergantung codec).</small>
                </div>
              ) : (
                <div className="file-card">
                  <div className="file-card-top">
                    <div className="file-icon"><Video size={23} /></div>
                    <div className="file-meta"><strong>{file.name}</strong><span>{formatBytes(file.size)} {duration ? `· ${formatDuration(duration)}` : ''}</span></div>
                    <button className="icon-button remove-file" onClick={() => { setFile(null); setResult(null); setProgress(0); setWebpUrl(''); }} disabled={busy} aria-label="Hapus video"><X size={18} /></button>
                  </div>
                  <video
                    ref={videoRef}
                    className="video-preview"
                    src={previewUrl}
                    controls
                    onLoadedMetadata={(e) => {
                      const v = e.currentTarget;
                      setDuration(v.duration);
                      setVideoSize({ width: v.videoWidth, height: v.videoHeight });
                    }}
                  />
                  <div className="video-info">
                    <span><Film size={14} /> {videoSize ? `${videoSize.width} × ${videoSize.height}` : 'Membaca resolusi...'}</span>
                    <span><Gauge size={14} /> {duration ? formatDuration(duration) : 'Durasi —'}</span>
                  </div>
                  <button className="text-button" onClick={() => fileInput.current?.click()}>Ganti video</button>
                  <input ref={fileInput} type="file" accept="video/*,.mkv,.avi,.m4v" hidden onChange={(e) => acceptFile(e.target.files?.[0])} />
                </div>
              )}

              {file && (
                <div className="processing-card">
                  <div className="processing-heading">
                    <div><span className="section-kicker">OUTPUT</span><h3>{activeTab === 'compress' ? 'Pengaturan kompresi' : 'Pengaturan konversi'}</h3></div>
                    <span className="auto-badge"><Sparkles size={13} /> Customizable</span>
                  </div>
                  <div className="settings-grid">
                    <label className="field">
                      <span>Format output</span>
                      <select value={settings.format} onChange={(e) => setSettings({ ...settings, format: e.target.value as OutputFormat, preset: 'custom' })}>
                        <option value="mp4" disabled={!formatSupport.mp4}>MP4 (H.264){formatSupport.mp4 ? '' : ' — tidak didukung browser ini'}</option>
                        <option value="webm" disabled={!formatSupport.webm}>WebM (VP9/VP8){formatSupport.webm ? '' : ' — tidak didukung browser ini'}</option>
                      </select>
                    </label>
                    <label className="field">
                      <span>Resolusi</span>
                      <select value={`${settings.width}x${settings.height}`} onChange={(e) => {
                        const [width, height] = e.target.value.split('x').map(Number);
                        setSettings({ ...settings, width, height, preset: 'custom' });
                      }}>
                        <option value="854x480">480p — 854 × 480</option>
                        <option value="1280x720">720p — 1280 × 720</option>
                        <option value="1920x1080">1080p — 1920 × 1080</option>
                        <option value="2560x1440">1440p — 2560 × 1440</option>
                        <option value="3840x2160">4K — 3840 × 2160</option>
                        <option value="1080x1920">Portrait — 1080 × 1920</option>
                        <option value="720x1280">Portrait — 720 × 1280</option>
                      </select>
                    </label>
                    <label className="field">
                      <span>Frame rate (FPS)</span>
                      <select value={settings.fps} onChange={(e) => setSettings({ ...settings, fps: Number(e.target.value), preset: 'custom' })}>
                        <option value="24">24 FPS</option><option value="30">30 FPS</option><option value="60">60 FPS</option><option value="120">120 FPS</option>
                      </select>
                    </label>
                    <label className="field">
                      <span>Audio bitrate</span>
                      <select value={settings.audioBitrate} onChange={(e) => setSettings({ ...settings, audioBitrate: Number(e.target.value) })}>
                        <option value="96">96 kbps</option><option value="128">128 kbps</option><option value="192">192 kbps</option><option value="256">256 kbps</option><option value="320">320 kbps</option>
                      </select>
                    </label>
                  </div>
                  <div className="toggle-list">
                    <label className="toggle-row">
                      <input type="checkbox" checked={settings.fpsBoost} onChange={(e) => setSettings({ ...settings, fpsBoost: e.target.checked })} />
                      <span><strong>FPS Boost</strong><small>Sisipkan frame baru (interpolasi) bila FPS target lebih tinggi dari video asli, mis. 30 → 60 atau 60 → 120.</small></span>
                    </label>
                    <label className="toggle-row">
                      <input type="checkbox" checked={settings.enhance} onChange={(e) => setSettings({ ...settings, enhance: e.target.checked })} />
                      <span><strong>Resolution Enhancement</strong><small>Perbesar dengan interpolasi bicubic + penajaman adaptif, mis. 480p → 1080p.</small></span>
                    </label>
                  </div>
                  <div className="slider-field">
                    <div className="slider-label"><label htmlFor="bitrate">Video bitrate</label><strong>{settings.bitrate} Mbps</strong></div>
                    <input id="bitrate" type="range" min="1" max="50" step="0.5" value={settings.bitrate} onChange={(e) => setSettings({ ...settings, bitrate: Number(e.target.value), preset: 'custom' })} />
                    <div className="range-labels"><span>1 Mbps · File kecil</span><span>50 Mbps · Kualitas tinggi</span></div>
                  </div>
                  {estimatedSize && <div className="estimate"><span>Estimasi ukuran hasil</span><strong>± {formatBytes(estimatedSize)}</strong><small>Perkiraan berdasarkan bitrate video + audio. Ukuran aktual bisa berbeda.</small></div>}
                  <button className="primary-button process-button" onClick={startConversion} disabled={busy}>
                    {busy ? <><LoaderCircle className="spin" size={18} /> Memproses {Math.round(progress * 100)}%</> : <><Sparkles size={17} /> {activeTab === 'compress' ? 'Mulai kompresi' : 'Konversi video'}</>}
                  </button>
                  {busy && <div className="progress-track"><div className="progress-fill" style={{ width: `${Math.round(progress * 100)}%` }} /></div>}
                  {busy && <button className="text-button cancel-button" onClick={cancelConversion}>Batalkan proses</button>}
                  <small className="realtime-note">Diproses dengan WebCodecs + WebGL bawaan browser. Setiap frame diberi waktu tepat, jadi FPS dan resolusi hasil selalu sesuai pilihan. Biarkan tab ini tetap terbuka dan terlihat selama proses.</small>
                </div>
              )}

              {error && <div className="error-box"><X size={17} /><span>{error}</span></div>}

              {result && (
                <div className="result-card">
                  <div className="result-title"><span className="success-icon"><Check size={18} /></span><div><strong>Video berhasil diproses!</strong><small>File siap disimpan ke perangkat.</small></div></div>
                  <div className="result-stats">
                    <div><small>Ukuran awal</small><strong>{formatBytes(result.originalSize)}</strong></div>
                    <div><small>Ukuran hasil</small><strong>{formatBytes(result.size)}</strong></div>
                    <div><small>Perubahan ukuran</small><strong className={result.size < result.originalSize ? 'positive' : ''}>{sizeChange < 0 ? `${sizeChange.toFixed(1)}%` : `+${sizeChange.toFixed(1)}%`}</strong></div>
                  </div>
                  <div className="result-specs">
                    <span>{result.stats.sourceWidth}×{result.stats.sourceHeight}{result.stats.sourceFps ? ` · ${result.stats.sourceFps} FPS` : ''}</span>
                    <span className="arrow">→</span>
                    <strong>{result.stats.width}×{result.stats.height} · {result.stats.fps} FPS</strong>
                    <small>{result.stats.outputFrames} frame{result.stats.interpolatedFrames > 0 ? `, ${result.stats.interpolatedFrames} hasil interpolasi` : ''} · {result.stats.videoCodec.startsWith('avc1') ? 'H.264' : result.stats.videoCodec.startsWith('vp8') ? 'VP8' : 'VP9'}{result.stats.audioCodec ? ` + ${result.stats.audioCodec.toUpperCase()}` : ''}</small>
                  </div>
                  <button className="primary-button download-button" onClick={downloadResult}><ArrowDownToLine size={18} /> Download {result.name}</button>
                  {result.size >= result.originalSize && <small className="result-note">Ukuran hasil lebih besar. Coba turunkan bitrate atau resolusi.</small>}
                </div>
              )}
            </div>

            <aside className="side-panel">
              <div className="side-section">
                <div className="side-title"><Sparkles size={16} /><h3>Preset cepat</h3></div>
                <p className="side-description">Pilih pengaturan yang direkomendasikan untuk platform tujuan.</p>
                <div className="preset-list">
                  {presets.map((preset) => (
                    <button key={preset.id} className={`preset-option ${settings.preset === preset.id ? 'selected' : ''}`} onClick={() => updatePreset(preset.id)} disabled={busy}>
                      <span className={`preset-symbol ${preset.id}`}><Play size={16} fill="currentColor" /></span>
                      <span className="preset-text"><strong>{preset.title}</strong><small>{preset.subtitle}</small></span>
                      {settings.preset === preset.id && <Check size={17} className="preset-check" />}
                    </button>
                  ))}
                  <button className={`preset-option ${settings.preset === 'custom' ? 'selected' : ''}`} onClick={() => setSettings({ ...settings, preset: 'custom' })}>
                    <span className="preset-symbol custom"><Settings2 size={17} /></span><span className="preset-text"><strong>Custom</strong><small>Atur semuanya sendiri</small></span>
                    {settings.preset === 'custom' && <Check size={17} className="preset-check" />}
                  </button>
                </div>
                <div className="tip-box"><Sparkles size={15} /><p><strong>Tips:</strong> Untuk video vertikal TikTok dan Reels, gunakan 1080 × 1920 dengan 30 atau 60 FPS. Bitrate 8–12 Mbps adalah titik awal yang baik.</p></div>
              </div>

              <div className="side-section webp-section">
                <div className="side-title"><ImageIcon size={16} /><h3>Ambil frame WebP</h3></div>
                <p className="side-description">Ekspor gambar dari posisi video saat ini menjadi WebP.</p>
                <button className="secondary-button" disabled={!file || busy} onClick={exportCurrentFrame}><ImageIcon size={16} /> Buat gambar WebP</button>
                {webpUrl && <a className="webp-download" href={webpUrl} download="framelite-frame.webp"><ArrowDownToLine size={15} /> Download frame.webp</a>}
              </div>
            </aside>
          </div>
        </section>

        <section className="feature-strip" id="how">
          <div className="feature"><span><Zap size={19} /></span><div><strong>Proses di perangkat</strong><small>Video tidak dikirim ke server.</small></div></div>
          <div className="feature"><span><Gauge size={19} /></span><div><strong>Kontrol bitrate & FPS</strong><small>Atur kualitas sesuai kebutuhan.</small></div></div>
          <div className="feature"><span><Film size={19} /></span><div><strong>Output MP4 & WebM</strong><small>Encoder bawaan browser, tanpa FFmpeg.</small></div></div>
        </section>

        <section className="info-section" id="privacy">
          <div className="info-icon"><LockKeyhole size={22} /></div>
          <div><h3>Privasi adalah prioritas</h3><p>FrameLite memproses video secara lokal di browser. File asli tidak diunggah ke server aplikasi. Browser tetap membutuhkan memori dan kemampuan codec perangkat untuk memproses video.</p></div>
        </section>
      </main>

      <footer><a className="brand footer-brand" href="#"><span className="brand-mark"><Clapperboard size={17} /></span><span>Frame<span className="brand-accent">Lite</span></span></a><span>Video tools made simple. <span className="footer-muted">© 2026 FrameLite</span></span></footer>
    </div>
  );
}

export default App;