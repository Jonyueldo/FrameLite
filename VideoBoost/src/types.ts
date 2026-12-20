export type OutputFormat = 'mp4' | 'webm';
export type Preset = 'custom' | 'tiktok' | 'instagram' | 'youtube';

export interface Settings {
  preset: Preset;
  format: OutputFormat;
  width: number;
  height: number;
  fps: number;
  bitrate: number;
  audioBitrate: number;
}