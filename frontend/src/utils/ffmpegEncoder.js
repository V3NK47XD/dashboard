import { FFmpeg } from '@ffmpeg/ffmpeg';
import { toBlobURL } from '@ffmpeg/util';
import { OUTPUT_FPS } from './timelapseConfig';

const CORE_VERSION = '0.12.10';
const CORE_CDN_BASES = [
  `https://cdn.jsdelivr.net/npm/@ffmpeg/core@${CORE_VERSION}/dist/esm`,
  `https://unpkg.com/@ffmpeg/core@${CORE_VERSION}/dist/esm`,
];

let ffmpegInstance = null;
let loadPromise = null;
let currentProgressHandler = null;
let currentLogHandler = null;

/**
 * Lazily loads single-threaded @ffmpeg/core so it runs on GitHub Pages and any
 * static host without COOP/COEP headers or SharedArrayBuffer.
 */
export async function ensureFFmpegLoaded({ onStatus } = {}) {
  if (ffmpegInstance && ffmpegInstance.loaded) {
    return ffmpegInstance;
  }
  if (loadPromise) {
    return loadPromise;
  }

  loadPromise = (async () => {
    const ffmpeg = new FFmpeg();

    ffmpeg.on('progress', ({ progress }) => {
      if (currentProgressHandler) {
        currentProgressHandler(Math.max(0, Math.min(1, progress || 0)));
      }
    });

    ffmpeg.on('log', ({ message }) => {
      if (currentLogHandler) {
        currentLogHandler(message);
      }
    });

    let lastError = null;
    for (const baseURL of CORE_CDN_BASES) {
      try {
        onStatus?.('Downloading FFmpeg WASM core (~31 MB, cached by browser)...');
        const [coreURL, wasmURL] = await Promise.all([
          toBlobURL(`${baseURL}/ffmpeg-core.js`, 'text/javascript'),
          toBlobURL(`${baseURL}/ffmpeg-core.wasm`, 'application/wasm'),
        ]);
        onStatus?.('Initializing FFmpeg WASM encoder...');
        await ffmpeg.load({ coreURL, wasmURL });
        ffmpegInstance = ffmpeg;
        return ffmpeg;
      } catch (err) {
        lastError = err;
        console.warn(`[FFmpeg] Failed loading from ${baseURL}:`, err);
      }
    }

    loadPromise = null;
    throw new Error(
      `Could not load FFmpeg WASM core from CDN. ${lastError?.message || 'Check your internet connection.'}`
    );
  })();

  return loadPromise;
}

export function isFFmpegLoaded() {
  return Boolean(ffmpegInstance && ffmpegInstance.loaded);
}

async function safeDelete(ffmpeg, filename) {
  try {
    await ffmpeg.deleteFile(filename);
  } catch {
    // Ignore missing virtual files during cleanup
  }
}

/**
 * Encodes a captured recording (either continuous WebM blob or snapshot JPEG frames)
 * into a universally playable H.264 MP4 using ffmpeg.wasm.
 */
export async function encodeTimelapse({
  mode,
  webmBlob,
  frames,
  speed,
  preset,
  outputFps = OUTPUT_FPS,
  onStatus,
  onProgress,
  onLog,
}) {
  const ffmpeg = await ensureFFmpegLoaded({ onStatus });

  currentProgressHandler = onProgress || null;
  currentLogHandler = onLog || null;

  const outputName = 'output.mp4';
  const writtenFiles = [];

  try {
    onProgress?.(0);

    if (mode === 'continuous') {
      if (!webmBlob || webmBlob.size === 0) {
        throw new Error('No video data was captured.');
      }

      const inputName = 'input.webm';
      onStatus?.('Loading recording into FFmpeg memory...');
      const bytes = new Uint8Array(await webmBlob.arrayBuffer());
      await ffmpeg.writeFile(inputName, bytes);
      writtenFiles.push(inputName);

      // Apply speed-up via setpts and guarantee even dimensions for yuv420p
      const filters = [];
      if (speed > 1) {
        filters.push(`setpts=PTS/${speed}`);
      }
      filters.push('scale=trunc(iw/2)*2:trunc(ih/2)*2');

      const args = [
        '-i',
        inputName,
        '-vf',
        filters.join(','),
        '-r',
        String(outputFps),
        '-c:v',
        'libx264',
        '-preset',
        preset.ffmpegPreset,
        '-crf',
        String(preset.crf),
        '-pix_fmt',
        'yuv420p',
        '-an',
        '-movflags',
        '+faststart',
        '-y',
        outputName,
      ];

      onStatus?.(`Encoding MP4 (${speed}x · ${preset.label} / ${preset.cpuLabel})...`);
      const exitCode = await ffmpeg.exec(args);
      if (exitCode !== 0) {
        throw new Error(`FFmpeg exited with code ${exitCode}.`);
      }
    } else {
      if (!frames || frames.length === 0) {
        throw new Error('No frames were captured for the timelapse.');
      }

      onStatus?.(`Preparing ${frames.length} captured frames...`);
      for (let i = 0; i < frames.length; i += 1) {
        const name = `frame_${String(i + 1).padStart(6, '0')}.jpg`;
        const buf = new Uint8Array(await frames[i].arrayBuffer());
        await ffmpeg.writeFile(name, buf);
        writtenFiles.push(name);
      }

      // If only 1 frame was captured, encode it briefly so output is valid
      const args = [
        '-framerate',
        String(outputFps),
        '-i',
        'frame_%06d.jpg',
        '-vf',
        'scale=trunc(iw/2)*2:trunc(ih/2)*2',
        '-c:v',
        'libx264',
        '-preset',
        preset.ffmpegPreset,
        '-crf',
        String(preset.crf),
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        '-y',
        outputName,
      ];

      onStatus?.(
        `Encoding ${frames.length} frames to MP4 (${speed}x · ${preset.label} / ${preset.cpuLabel})...`
      );
      const exitCode = await ffmpeg.exec(args);
      if (exitCode !== 0) {
        throw new Error(`FFmpeg exited with code ${exitCode}.`);
      }
    }

    onStatus?.('Finalizing MP4 file...');
    const data = await ffmpeg.readFile(outputName);
    const mp4Bytes = data instanceof Uint8Array ? data.slice() : new Uint8Array(data);
    const mp4Blob = new Blob([mp4Bytes], { type: 'video/mp4' });
    onProgress?.(1);
    return mp4Blob;
  } finally {
    currentProgressHandler = null;
    currentLogHandler = null;
    await safeDelete(ffmpeg, outputName);
    for (const file of writtenFiles) {
      await safeDelete(ffmpeg, file);
    }
  }
}
