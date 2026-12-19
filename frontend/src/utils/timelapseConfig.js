export const OUTPUT_FPS = 30;

export const TIMELAPSE_SPEEDS = [1, 2, 5, 10, 20, 50, 100, 200, 500];

/**
 * Speeds <= 5x use browser-native MediaRecorder (low CPU, smooth capture, tiny RAM)
 * and speed up via ffmpeg `setpts`.
 * Speeds >= 10x use Web-Worker-timed canvas snapshots (near-zero CPU & small RAM
 * even across multi-hour recordings) and stitch JPEG frames in ffmpeg.wasm.
 */
export function getCaptureMode(speed) {
  return speed <= 5 ? 'continuous' : 'snapshot';
}

/**
 * Ideal capture interval in milliseconds for snapshot mode at OUTPUT_FPS.
 */
export function getSnapshotIntervalMs(speed, outputFps = OUTPUT_FPS) {
  return Math.round((1000 * speed) / outputFps);
}

/**
 * Three-step slider mapping CPU load during recording + ffmpeg.wasm encode preset.
 *
 * Notice the natural tradeoff of x264:
 * - Lower CPU work (`veryfast` + 720p cap + lighter JPEG/bitrate) encodes fastest
 *   and keeps CPU usage low during recording, at the cost of a slightly larger file.
 * - `medium` balances CPU usage, speed, quality, and file size.
 * - Higher CPU work (`slow` + up to 1440p + higher JPEG/bitrate) uses more CPU
 *   and encodes slower, producing the sharpest & smallest MP4 output.
 */
export const ENCODING_PRESETS = [
  {
    id: 'fast',
    label: 'Fast',
    cpuLabel: 'Low CPU',
    ffmpegPreset: 'veryfast',
    crf: 26,
    maxWidth: 1280,
    maxHeight: 720,
    jpegQuality: 0.72,
    recorderBitrate: 2_500_000,
    accent: '#10b981',
    summary: 'Lowest CPU during recording, fastest encode, larger file (720p cap).',
  },
  {
    id: 'medium',
    label: 'Medium',
    cpuLabel: 'Balanced CPU',
    ffmpegPreset: 'medium',
    crf: 23,
    maxWidth: 1920,
    maxHeight: 1080,
    jpegQuality: 0.85,
    recorderBitrate: 5_000_000,
    accent: '#f59e0b',
    summary: 'Balanced CPU load, encoding speed, and compression (1080p cap).',
  },
  {
    id: 'slow',
    label: 'Slow',
    cpuLabel: 'High CPU',
    ffmpegPreset: 'slow',
    crf: 20,
    maxWidth: 2560,
    maxHeight: 1440,
    jpegQuality: 0.92,
    recorderBitrate: 8_000_000,
    accent: '#f43f5e',
    summary: 'Higher CPU usage and slower encode for sharpest quality & smallest MP4 (1440p cap).',
  },
];

/**
 * Scales source dimensions down to fit inside maxWidth × maxHeight while preserving
 * aspect ratio and guaranteeing even dimensions (required by libx264 yuv420p).
 */
export function computeEvenDimensions(srcWidth, srcHeight, maxWidth, maxHeight) {
  const safeW = Math.max(2, srcWidth || 1280);
  const safeH = Math.max(2, srcHeight || 720);
  const scale = Math.min(1, maxWidth / safeW, maxHeight / safeH);
  const width = Math.max(2, Math.floor((safeW * scale) / 2) * 2);
  const height = Math.max(2, Math.floor((safeH * scale) / 2) * 2);
  return { width, height };
}

/**
 * Formats seconds into HH:MM:SS or MM:SS.
 */
export function formatDuration(totalSeconds) {
  const secs = Math.max(0, Math.floor(totalSeconds || 0));
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/**
 * Formats capture interval nicely (e.g., "333 ms", "1.7s", "16.7s").
 */
export function formatInterval(ms) {
  if (ms < 1000) return `${ms} ms`;
  const seconds = ms / 1000;
  return `${seconds >= 10 ? seconds.toFixed(1) : seconds.toFixed(2)}s`;
}

/**
 * Formats byte size into KB / MB.
 */
export function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(0)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Picks the best supported MediaRecorder MIME type for screen capture.
 */
export function pickRecorderMimeType() {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = [
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
  ];
  for (const type of candidates) {
    if (MediaRecorder.isTypeSupported(type)) {
      return type;
    }
  }
  return '';
}

/**
 * Builds a clean filename for downloading the encoded MP4 timelapse.
 */
export function buildOutputFilename(speed, ext = 'mp4') {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
  return `timelapse-${speed}x-${stamp}.${ext}`;
}
