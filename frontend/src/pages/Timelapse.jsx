import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import {
  Video,
  Square,
  Pause,
  Play,
  Download,
  RotateCcw,
  Cpu,
  Gauge,
  Eye,
  EyeOff,
  Loader2,
  AlertCircle,
  CheckCircle2,
  Film,
  Sparkles,
  RefreshCw,
} from 'lucide-react';
import {
  OUTPUT_FPS,
  TIMELAPSE_SPEEDS,
  ENCODING_PRESETS,
  getCaptureMode,
  getSnapshotIntervalMs,
  computeEvenDimensions,
  formatDuration,
  formatInterval,
  formatBytes,
  pickRecorderMimeType,
  buildOutputFilename,
} from '../utils/timelapseConfig';
import {
  ensureFFmpegLoaded,
  isFFmpegLoaded,
  encodeTimelapse,
} from '../utils/ffmpegEncoder';

/**
 * Creates a lightweight inline Web Worker timer so snapshot intervals are not
 * heavily throttled when the user switches to another window or tab.
 */
function createWorkerTimer(intervalMs, onTick) {
  const code = `
    let id = null;
    self.onmessage = (e) => {
      if (e.data === 'stop') {
        if (id !== null) clearInterval(id);
        id = null;
        return;
      }
      if (e.data && typeof e.data.intervalMs === 'number') {
        if (id !== null) clearInterval(id);
        id = setInterval(() => self.postMessage('tick'), e.data.intervalMs);
      }
    };
  `;
  const blob = new Blob([code], { type: 'application/javascript' });
  const url = URL.createObjectURL(blob);
  const worker = new Worker(url);
  worker.onmessage = () => onTick();
  worker.postMessage({ intervalMs });
  return {
    stop() {
      try {
        worker.postMessage('stop');
        worker.terminate();
      } catch {
        // Ignore termination errors
      }
      URL.revokeObjectURL(url);
    },
  };
}

export default function Timelapse() {
  // User controls
  const [presetIndex, setPresetIndex] = useState(1); // 0: fast (Low CPU), 1: medium, 2: slow (High CPU)
  const [speedIndex, setSpeedIndex] = useState(3); // default: 10x
  const [hidePreview, setHidePreview] = useState(false);

  // Recorder lifecycle: idle | recording | paused | encoding | done | error
  const [phase, setPhase] = useState('idle');
  const [notice, setNotice] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  // Encoder state
  const [encoderReady, setEncoderReady] = useState(() => isFFmpegLoaded());
  const [isPreloading, setIsPreloading] = useState(false);
  const [encodeStatus, setEncodeStatus] = useState('');
  const [encodeProgress, setEncodeProgress] = useState(0);
  const [lastLog, setLastLog] = useState('');

  // Live capture metrics
  const [elapsedSec, setElapsedSec] = useState(0);
  const [frameCount, setFrameCount] = useState(0);
  const [rawBytes, setRawBytes] = useState(0);
  const [captureDims, setCaptureDims] = useState({ width: 0, height: 0 });

  // Active recording metadata (snapshot of settings at recording start)
  const [sessionMeta, setSessionMeta] = useState(null);
  const [hasRawCapture, setHasRawCapture] = useState(false);
  const [hasWebmFallback, setHasWebmFallback] = useState(false);

  // Completed output state
  const [outputUrl, setOutputUrl] = useState('');
  const [outputSize, setOutputSize] = useState(0);
  const [outputPresetId, setOutputPresetId] = useState('medium');
  const [reencodePresetIndex, setReencodePresetIndex] = useState(1);

  // Refs for binary data & browser resources
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const streamRef = useRef(null);
  const mediaRecorderRef = useRef(null);
  const webmChunksRef = useRef([]);
  const webmBlobRef = useRef(null);
  const framesRef = useRef([]);
  const workerTimerRef = useRef(null);
  const elapsedTimerRef = useRef(null);
  const startedAtRef = useRef(0);
  const pausedAccumMsRef = useRef(0);
  const pausedAtRef = useRef(0);
  const isPausedRef = useRef(false);
  const isStoppingRef = useRef(false);
  const isCapturingFrameRef = useRef(false);
  const outputUrlRef = useRef('');
  const sessionMetaRef = useRef(null);

  const preset = ENCODING_PRESETS[presetIndex];
  const speed = TIMELAPSE_SPEEDS[speedIndex];
  const captureMode = getCaptureMode(speed);
  const snapshotIntervalMs = getSnapshotIntervalMs(speed, OUTPUT_FPS);
  const isRecordingActive = phase === 'recording' || phase === 'paused';

  const exampleOutputSec = useMemo(() => (10 * 60) / speed, [speed]);
  const liveEstOutputSec = useMemo(() => {
    const activeSpeed = sessionMeta?.speed || speed;
    const activeMode = sessionMeta?.mode || captureMode;
    if (activeMode === 'snapshot') {
      return frameCount / OUTPUT_FPS;
    }
    return elapsedSec / activeSpeed;
  }, [sessionMeta, speed, captureMode, frameCount, elapsedSec]);

  const stopWorkerAndElapsed = useCallback(() => {
    if (workerTimerRef.current) {
      workerTimerRef.current.stop();
      workerTimerRef.current = null;
    }
    if (elapsedTimerRef.current) {
      clearInterval(elapsedTimerRef.current);
      elapsedTimerRef.current = null;
    }
  }, []);

  const stopStreamTracks = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {
          // Ignore track stop errors
        }
      });
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  const revokeOutputUrl = useCallback(() => {
    if (outputUrlRef.current) {
      URL.revokeObjectURL(outputUrlRef.current);
      outputUrlRef.current = '';
    }
    setOutputUrl('');
    setOutputSize(0);
  }, []);

  // Cleanup all streams/workers/object URLs on unmount
  useEffect(() => {
    return () => {
      stopWorkerAndElapsed();
      stopStreamTracks();
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        try {
          mediaRecorderRef.current.stop();
        } catch {
          // Ignore
        }
      }
      revokeOutputUrl();
    };
  }, [stopWorkerAndElapsed, stopStreamTracks, revokeOutputUrl]);

  // Run FFmpeg encoding using stored raw data in refs
  const runEncode = useCallback(
    async (meta, selectedPreset) => {
      setPhase('encoding');
      setErrorMsg('');
      setEncodeProgress(0);
      setLastLog('');
      setEncodeStatus('Preparing FFmpeg WASM encoder...');

      try {
        const mp4Blob = await encodeTimelapse({
          mode: meta.mode,
          webmBlob: webmBlobRef.current,
          frames: framesRef.current,
          speed: meta.speed,
          preset: selectedPreset,
          outputFps: OUTPUT_FPS,
          onStatus: (msg) => setEncodeStatus(msg),
          onProgress: (p) => setEncodeProgress(p),
          onLog: (line) => {
            if (line && line.trim()) {
              setLastLog(line.trim());
            }
          },
        });

        setEncoderReady(true);
        revokeOutputUrl();
        const url = URL.createObjectURL(mp4Blob);
        outputUrlRef.current = url;
        setOutputUrl(url);
        setOutputSize(mp4Blob.size);
        setOutputPresetId(selectedPreset.id);
        setReencodePresetIndex(ENCODING_PRESETS.findIndex((p) => p.id === selectedPreset.id));
        setPhase('done');
      } catch (err) {
        console.error('[Timelapse] Encoding error:', err);
        setErrorMsg(err?.message || 'Encoding failed.');
        setPhase('error');
      }
    },
    [revokeOutputUrl]
  );

  // Captures a single downscaled JPEG snapshot onto the offscreen canvas
  const captureSnapshotFrame = useCallback((targetPreset) => {
    const video = videoRef.current;
    if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
      return;
    }
    if (isCapturingFrameRef.current || isPausedRef.current) {
      return;
    }
    isCapturingFrameRef.current = true;

    let canvas = canvasRef.current;
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvasRef.current = canvas;
    }

    const dims = computeEvenDimensions(
      video.videoWidth,
      video.videoHeight,
      targetPreset.maxWidth,
      targetPreset.maxHeight
    );

    if (canvas.width !== dims.width || canvas.height !== dims.height) {
      canvas.width = dims.width;
      canvas.height = dims.height;
      setCaptureDims(dims);
    }

    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) {
      isCapturingFrameRef.current = false;
      return;
    }

    ctx.drawImage(video, 0, 0, dims.width, dims.height);

    canvas.toBlob(
      (blob) => {
        isCapturingFrameRef.current = false;
        if (!blob || isStoppingRef.current) return;
        framesRef.current.push(blob);
        setFrameCount(framesRef.current.length);
        setRawBytes((prev) => prev + blob.size);
      },
      'image/jpeg',
      targetPreset.jpegQuality
    );
  }, []);

  // Stops active recording and kicks off FFmpeg encoding
  const handleStop = useCallback(async () => {
    if (isStoppingRef.current) return;
    isStoppingRef.current = true;

    const meta = sessionMetaRef.current;
    if (!meta) {
      isStoppingRef.current = false;
      return;
    }

    // Freeze elapsed duration accurately
    const now = Date.now();
    const pausedMs = isPausedRef.current
      ? pausedAccumMsRef.current + (now - pausedAtRef.current)
      : pausedAccumMsRef.current;
    const finalElapsed = Math.max(0, Math.floor((now - startedAtRef.current - pausedMs) / 1000));
    setElapsedSec(finalElapsed);

    stopWorkerAndElapsed();

    if (meta.mode === 'continuous') {
      const recorder = mediaRecorderRef.current;
      if (recorder && recorder.state !== 'inactive') {
        await new Promise((resolve) => {
          recorder.addEventListener('stop', resolve, { once: true });
          try {
            recorder.stop();
          } catch {
            resolve();
          }
        });
      }
      mediaRecorderRef.current = null;
      stopStreamTracks();

      const mime = recorder?.mimeType || 'video/webm';
      const blob = new Blob(webmChunksRef.current, { type: mime });
      webmBlobRef.current = blob;
      setRawBytes(blob.size);
      setHasRawCapture(blob.size > 0);
      setHasWebmFallback(blob.size > 0);
      isStoppingRef.current = false;

      if (blob.size === 0) {
        setErrorMsg('No video data was captured. Try recording for at least a second.');
        setPhase('error');
        return;
      }
      await runEncode(meta, meta.preset);
    } else {
      // Wait briefly if a snapshot toBlob is mid-flight
      let waitLoops = 0;
      while (isCapturingFrameRef.current && waitLoops < 15) {
        await new Promise((r) => setTimeout(r, 40));
        waitLoops += 1;
      }
      stopStreamTracks();
      isStoppingRef.current = false;
      setHasRawCapture(framesRef.current.length > 0);
      setHasWebmFallback(false);

      if (framesRef.current.length === 0) {
        setErrorMsg('No frames were captured before stopping.');
        setPhase('error');
        return;
      }
      await runEncode(meta, meta.preset);
    }
  }, [stopWorkerAndElapsed, stopStreamTracks, runEncode]);

  // Start screen capture session
  const handleStart = useCallback(async () => {
    setErrorMsg('');
    setNotice('');
    revokeOutputUrl();

    // Clear previous raw buffers
    webmChunksRef.current = [];
    webmBlobRef.current = null;
    framesRef.current = [];
    setFrameCount(0);
    setRawBytes(0);
    setHasRawCapture(false);
    setHasWebmFallback(false);
    setElapsedSec(0);
    setCaptureDims({ width: 0, height: 0 });
    isPausedRef.current = false;
    isStoppingRef.current = false;
    pausedAccumMsRef.current = 0;
    pausedAtRef.current = 0;

    const chosenPreset = ENCODING_PRESETS[presetIndex];
    const chosenSpeed = TIMELAPSE_SPEEDS[speedIndex];
    const chosenMode = getCaptureMode(chosenSpeed);
    const intervalMs = getSnapshotIntervalMs(chosenSpeed, OUTPUT_FPS);

    let stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          frameRate: chosenMode === 'continuous' ? { ideal: OUTPUT_FPS, max: OUTPUT_FPS } : { ideal: 10, max: 15 },
          width: { ideal: chosenPreset.maxWidth },
          height: { ideal: chosenPreset.maxHeight },
        },
        audio: false,
      });
    } catch (err) {
      if (err?.name === 'NotAllowedError' || err?.name === 'AbortError') {
        setNotice('Screen sharing cancelled.');
        return;
      }
      setErrorMsg(`Could not start screen capture: ${err?.message || 'Unknown error.'}`);
      return;
    }

    streamRef.current = stream;

    const videoTrack = stream.getVideoTracks()[0];
    if (videoTrack) {
      // Handle user clicking browser's native "Stop sharing" pill
      videoTrack.addEventListener('ended', () => {
        if (!isStoppingRef.current && sessionMetaRef.current) {
          handleStop();
        }
      });
    }

    const video = videoRef.current;
    if (video) {
      video.srcObject = stream;
      await video.play().catch(() => {});
      // Wait for metadata so videoWidth/videoHeight are populated
      if (!video.videoWidth) {
        await new Promise((resolve) => {
          const onMeta = () => {
            video.removeEventListener('loadedmetadata', onMeta);
            resolve();
          };
          video.addEventListener('loadedmetadata', onMeta);
          setTimeout(resolve, 1200);
        });
      }
    }

    const dims = computeEvenDimensions(
      video?.videoWidth || 1280,
      video?.videoHeight || 720,
      chosenPreset.maxWidth,
      chosenPreset.maxHeight
    );
    setCaptureDims(dims);

    const meta = {
      mode: chosenMode,
      speed: chosenSpeed,
      preset: chosenPreset,
      intervalMs,
      dims,
    };
    sessionMetaRef.current = meta;
    setSessionMeta(meta);

    if (chosenMode === 'continuous') {
      const mimeType = pickRecorderMimeType();
      try {
        const options = {
          videoBitsPerSecond: chosenPreset.recorderBitrate,
          ...(mimeType ? { mimeType } : {}),
        };
        const recorder = new MediaRecorder(stream, options);
        recorder.addEventListener('dataavailable', (e) => {
          if (e.data && e.data.size > 0) {
            webmChunksRef.current.push(e.data);
            setRawBytes((prev) => prev + e.data.size);
          }
        });
        recorder.start(1000);
        mediaRecorderRef.current = recorder;
      } catch (err) {
        stopStreamTracks();
        setErrorMsg(`MediaRecorder failed to start: ${err?.message || 'Unsupported browser configuration.'}`);
        return;
      }
    } else {
      // Grab an immediate initial frame at t = 0 so short recordings always have content
      setTimeout(() => {
        if (!isStoppingRef.current && !isPausedRef.current) {
          captureSnapshotFrame(chosenPreset);
        }
      }, 150);

      workerTimerRef.current = createWorkerTimer(intervalMs, () => {
        if (!isPausedRef.current && !isStoppingRef.current) {
          captureSnapshotFrame(chosenPreset);
        }
      });
    }

    startedAtRef.current = Date.now();
    elapsedTimerRef.current = setInterval(() => {
      if (isPausedRef.current) return;
      const elapsed = Math.floor(
        (Date.now() - startedAtRef.current - pausedAccumMsRef.current) / 1000
      );
      setElapsedSec(Math.max(0, elapsed));
    }, 250);

    setPhase('recording');
  }, [
    presetIndex,
    speedIndex,
    revokeOutputUrl,
    handleStop,
    stopStreamTracks,
    captureSnapshotFrame,
  ]);

  const handleTogglePause = useCallback(() => {
    const meta = sessionMetaRef.current;
    if (!meta) return;

    if (!isPausedRef.current) {
      isPausedRef.current = true;
      pausedAtRef.current = Date.now();
      if (meta.mode === 'continuous' && mediaRecorderRef.current?.state === 'recording') {
        try {
          mediaRecorderRef.current.pause();
        } catch {
          // Ignore pause errors
        }
      }
      setPhase('paused');
    } else {
      isPausedRef.current = false;
      pausedAccumMsRef.current += Date.now() - pausedAtRef.current;
      pausedAtRef.current = 0;
      if (meta.mode === 'continuous' && mediaRecorderRef.current?.state === 'paused') {
        try {
          mediaRecorderRef.current.resume();
        } catch {
          // Ignore resume errors
        }
      }
      setPhase('recording');
    }
  }, []);

  const handlePreloadEncoder = useCallback(async () => {
    if (isPreloading || encoderReady) return;
    setIsPreloading(true);
    setNotice('');
    try {
      await ensureFFmpegLoaded({
        onStatus: (msg) => setNotice(msg),
      });
      setEncoderReady(true);
      setNotice('FFmpeg WASM encoder is ready in memory.');
    } catch (err) {
      setNotice('');
      setErrorMsg(err?.message || 'Failed to preload FFmpeg WASM.');
    } finally {
      setIsPreloading(false);
    }
  }, [isPreloading, encoderReady]);

  const handleDownloadMp4 = useCallback(() => {
    if (!outputUrl) return;
    const a = document.createElement('a');
    a.href = outputUrl;
    a.download = buildOutputFilename(sessionMeta?.speed || speed, 'mp4');
    document.body.appendChild(a);
    a.click();
    a.remove();
  }, [outputUrl, sessionMeta, speed]);

  const handleDownloadFallbackWebm = useCallback(() => {
    if (!webmBlobRef.current) return;
    const url = URL.createObjectURL(webmBlobRef.current);
    const a = document.createElement('a');
    a.href = url;
    a.download = buildOutputFilename(sessionMeta?.speed || speed, 'webm');
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, [sessionMeta, speed]);

  const handleReencode = useCallback(async () => {
    const meta = sessionMetaRef.current;
    if (!meta) return;
    const nextPreset = ENCODING_PRESETS[reencodePresetIndex];
    await runEncode(meta, nextPreset);
  }, [reencodePresetIndex, runEncode]);

  const handleRetryEncode = useCallback(async () => {
    const meta = sessionMetaRef.current;
    if (!meta) return;
    await runEncode(meta, meta.preset);
  }, [runEncode]);

  const handleNewRecording = useCallback(() => {
    stopWorkerAndElapsed();
    stopStreamTracks();
    revokeOutputUrl();
    webmChunksRef.current = [];
    webmBlobRef.current = null;
    framesRef.current = [];
    sessionMetaRef.current = null;
    setSessionMeta(null);
    setFrameCount(0);
    setRawBytes(0);
    setHasRawCapture(false);
    setHasWebmFallback(false);
    setElapsedSec(0);
    setCaptureDims({ width: 0, height: 0 });
    setErrorMsg('');
    setNotice('');
    setEncodeStatus('');
    setEncodeProgress(0);
    setLastLog('');
    setPhase('idle');
  }, [stopWorkerAndElapsed, stopStreamTracks, revokeOutputUrl]);

  const activePreset = sessionMeta?.preset || preset;
  const activeSpeed = sessionMeta?.speed || speed;
  const activeMode = sessionMeta?.mode || captureMode;
  const progressPct = Math.round(encodeProgress * 100);

  return (
    <div className="page-responsive-container" style={{ paddingTop: '0.75rem', paddingBottom: '1.5rem' }}>
      {/* Page Header Strip */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: '0.75rem',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
          <div
            style={{
              width: '40px',
              height: '40px',
              borderRadius: '12px',
              background: 'rgba(244, 63, 94, 0.14)',
              border: '1px solid rgba(244, 63, 94, 0.35)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#fb7185',
            }}
          >
            <Film size={20} />
          </div>
          <div>
            <h1 style={{ fontSize: '1.25rem', fontWeight: 800, letterSpacing: '-0.02em' }}>
              Timelapse Recorder
            </h1>
            <p style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
              Desktop-only screen capture · 100% local encoding via FFmpeg WASM
            </p>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          <span
            style={{
              fontSize: '0.72rem',
              fontWeight: 600,
              padding: '0.28rem 0.65rem',
              borderRadius: '9999px',
              border: `1px solid ${encoderReady ? 'rgba(16, 185, 129, 0.4)' : '#2a2a2a'}`,
              backgroundColor: encoderReady ? 'rgba(16, 185, 129, 0.12)' : '#141414',
              color: encoderReady ? '#34d399' : '#9e9e9e',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '0.35rem',
            }}
          >
            {encoderReady ? <CheckCircle2 size={13} /> : <Cpu size={13} />}
            {encoderReady ? 'FFmpeg Ready' : 'FFmpeg Lazy-Loaded'}
          </span>

          {!encoderReady && phase === 'idle' && (
            <button
              className="btn btn-secondary btn-sm"
              onClick={handlePreloadEncoder}
              disabled={isPreloading}
            >
              {isPreloading ? <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} /> : <Sparkles size={13} />}
              {isPreloading ? 'Loading...' : 'Preload'}
            </button>
          )}
        </div>
      </div>

      {/* Main 2-Column PC Layout */}
      <div className="timelapse-grid">
        {/* LEFT COLUMN: Preview / Active Capture Stage / Encoding / Result */}
        <div
          className="card"
          style={{
            backgroundColor: '#121212',
            border: '1.5px solid rgba(244, 63, 94, 0.3)',
            borderTop: '3px solid #f43f5e',
            borderRadius: '18px',
            boxShadow: '0 12px 36px rgba(0, 0, 0, 0.55), 0 0 18px rgba(244, 63, 94, 0.06)',
            display: 'flex',
            flexDirection: 'column',
            gap: '1rem',
          }}
        >
          {/* Stage Top Bar */}
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              {phase === 'recording' && <span className="rec-dot-pulse" />}
              {phase === 'paused' && (
                <span style={{ width: '9px', height: '9px', borderRadius: '50%', backgroundColor: '#f59e0b' }} />
              )}
              <span style={{ fontSize: '0.8rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.06em', color: phase === 'recording' ? '#fb7185' : phase === 'paused' ? '#fbbf24' : phase === 'done' ? '#34d399' : '#9e9e9e' }}>
                {phase === 'idle' && 'Preview Stage'}
                {phase === 'recording' && `Recording · ${activeSpeed}x`}
                {phase === 'paused' && `Paused · ${activeSpeed}x`}
                {phase === 'encoding' && 'Encoding MP4'}
                {phase === 'done' && 'Timelapse Ready'}
                {phase === 'error' && 'Attention Needed'}
              </span>
            </div>

            {isRecordingActive && (
              <button
                className="btn btn-secondary btn-sm"
                onClick={() => setHidePreview((v) => !v)}
                title={hidePreview ? 'Show live preview' : 'Hide preview to save extra CPU/GPU'}
              >
                {hidePreview ? <Eye size={13} /> : <EyeOff size={13} />}
                {hidePreview ? 'Show Preview' : 'Hide Preview'}
              </button>
            )}
          </div>

          {/* Stage Viewport */}
          <div
            style={{
              position: 'relative',
              width: '100%',
              aspectRatio: '16 / 9',
              backgroundColor: '#070707',
              borderRadius: '12px',
              border: '1px solid #222',
              overflow: 'hidden',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            {/* Keep the live video element mounted & decoding even when visually hidden */}
            <video
              ref={videoRef}
              muted
              playsInline
              autoPlay
              style={
                isRecordingActive && !hidePreview
                  ? { width: '100%', height: '100%', objectFit: 'contain', display: 'block' }
                  : { position: 'absolute', width: '1px', height: '1px', opacity: 0, pointerEvents: 'none' }
              }
            />

            {phase === 'idle' && (
              <div style={{ textAlign: 'center', padding: '1.5rem', maxWidth: '400px' }}>
                <div
                  style={{
                    width: '56px',
                    height: '56px',
                    borderRadius: '16px',
                    backgroundColor: 'rgba(244, 63, 94, 0.12)',
                    border: '1px solid rgba(244, 63, 94, 0.3)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    margin: '0 auto 1rem',
                    color: '#fb7185',
                  }}
                >
                  <Video size={26} />
                </div>
                <div style={{ fontWeight: 700, fontSize: '1rem', marginBottom: '0.35rem' }}>
                  Ready to capture your screen
                </div>
                <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', lineHeight: 1.5 }}>
                  Choose your CPU / encoding profile and timelapse speed on the right, then click{' '}
                  <strong style={{ color: '#fff' }}>Start Recording</strong>. Nothing leaves your computer.
                </p>
              </div>
            )}

            {isRecordingActive && hidePreview && (
              <div style={{ textAlign: 'center', padding: '1.5rem' }}>
                <EyeOff size={28} color="#666" style={{ marginBottom: '0.5rem' }} />
                <div style={{ fontSize: '0.9rem', fontWeight: 600, color: '#bbb' }}>
                  Preview hidden to save CPU &amp; GPU
                </div>
                <div style={{ fontSize: '0.78rem', color: '#666', marginTop: '0.25rem' }}>
                  Screen capture is actively running in the background.
                </div>
              </div>
            )}

            {phase === 'encoding' && (
              <div style={{ width: '100%', maxWidth: '420px', padding: '1.5rem', textAlign: 'center' }}>
                <Loader2
                  size={34}
                  color="#fb7185"
                  style={{ animation: 'spin 1s linear infinite', margin: '0 auto 0.85rem' }}
                />
                <div style={{ fontWeight: 700, fontSize: '0.98rem', marginBottom: '0.3rem' }}>
                  {encodeStatus || 'Encoding timelapse...'}
                </div>
                <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', marginBottom: '1rem' }}>
                  {activeSpeed}x · {activePreset.label} ({activePreset.cpuLabel}) · H.264 MP4
                </div>
                <div
                  style={{
                    width: '100%',
                    height: '8px',
                    backgroundColor: '#1f1f1f',
                    borderRadius: '9999px',
                    overflow: 'hidden',
                    marginBottom: '0.45rem',
                  }}
                >
                  <div
                    style={{
                      width: `${Math.max(progressPct, 4)}%`,
                      height: '100%',
                      background: 'linear-gradient(90deg, #f43f5e, #f59e0b)',
                      borderRadius: '9999px',
                      transition: 'width 0.2s ease',
                    }}
                  />
                </div>
                <div style={{ fontSize: '0.76rem', fontWeight: 700, color: '#fb7185', fontVariantNumeric: 'tabular-nums' }}>
                  {progressPct}%
                </div>
                {lastLog && (
                  <div
                    style={{
                      marginTop: '0.75rem',
                      fontSize: '0.68rem',
                      color: '#666',
                      fontFamily: 'monospace',
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {lastLog}
                  </div>
                )}
              </div>
            )}

            {phase === 'done' && outputUrl && (
              <video
                src={outputUrl}
                controls
                playsInline
                style={{ width: '100%', height: '100%', objectFit: 'contain', display: 'block', backgroundColor: '#000' }}
              />
            )}

            {phase === 'error' && (
              <div style={{ textAlign: 'center', padding: '1.5rem', maxWidth: '420px' }}>
                <AlertCircle size={32} color="#f87171" style={{ margin: '0 auto 0.65rem' }} />
                <div style={{ fontWeight: 700, fontSize: '0.96rem', color: '#fca5a5', marginBottom: '0.35rem' }}>
                  Recording / Encoding Error
                </div>
                <p style={{ fontSize: '0.8rem', color: '#aaa', lineHeight: 1.45 }}>
                  {errorMsg || 'Something went wrong while processing the recording.'}
                </p>
              </div>
            )}
          </div>

          {/* Live / Result Metrics Strip */}
          {(isRecordingActive || phase === 'done') && (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
                gap: '0.6rem',
              }}
            >
              <div style={{ background: '#0c0c0c', border: '1px solid #1f1f1f', borderRadius: '10px', padding: '0.6rem 0.7rem' }}>
                <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)', textTransform: 'uppercase' }}>Elapsed</div>
                <div style={{ fontSize: '0.95rem', fontWeight: 700, fontVariantNumeric: 'tabular-nums', marginTop: '0.1rem' }}>
                  {formatDuration(elapsedSec)}
                </div>
              </div>
              <div style={{ background: '#0c0c0c', border: '1px solid #1f1f1f', borderRadius: '10px', padding: '0.6rem 0.7rem' }}>
                <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)', textTransform: 'uppercase' }}>Est. Output</div>
                <div style={{ fontSize: '0.95rem', fontWeight: 700, color: '#fb7185', fontVariantNumeric: 'tabular-nums', marginTop: '0.1rem' }}>
                  {formatDuration(liveEstOutputSec)}
                </div>
              </div>
              <div style={{ background: '#0c0c0c', border: '1px solid #1f1f1f', borderRadius: '10px', padding: '0.6rem 0.7rem' }}>
                <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                  {phase === 'done' ? 'MP4 Size' : activeMode === 'snapshot' ? 'Frames' : 'Buffer'}
                </div>
                <div style={{ fontSize: '0.95rem', fontWeight: 700, fontVariantNumeric: 'tabular-nums', marginTop: '0.1rem' }}>
                  {phase === 'done'
                    ? formatBytes(outputSize)
                    : activeMode === 'snapshot'
                    ? `${frameCount}`
                    : formatBytes(rawBytes)}
                </div>
              </div>
              <div style={{ background: '#0c0c0c', border: '1px solid #1f1f1f', borderRadius: '10px', padding: '0.6rem 0.7rem' }}>
                <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)', textTransform: 'uppercase' }}>Resolution</div>
                <div style={{ fontSize: '0.95rem', fontWeight: 700, fontVariantNumeric: 'tabular-nums', marginTop: '0.1rem' }}>
                  {captureDims.width ? `${captureDims.width}×${captureDims.height}` : '—'}
                </div>
              </div>
            </div>
          )}

          {/* Post-encode Actions */}
          {phase === 'done' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
              <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap' }}>
                <button
                  className="btn"
                  onClick={handleDownloadMp4}
                  style={{ backgroundColor: '#f43f5e', color: '#fff', flex: 1, minWidth: '160px' }}
                >
                  <Download size={16} />
                  Download MP4 ({formatBytes(outputSize)})
                </button>
                <button className="btn btn-secondary" onClick={handleNewRecording}>
                  <RotateCcw size={15} />
                  New Recording
                </button>
              </div>

              {hasRawCapture && (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: '0.5rem',
                    padding: '0.65rem 0.8rem',
                    backgroundColor: '#0c0c0c',
                    borderRadius: '10px',
                    border: '1px solid #202020',
                  }}
                >
                  <span style={{ fontSize: '0.76rem', color: 'var(--text-secondary)' }}>
                    Encoded with <strong style={{ color: '#fff' }}>{ENCODING_PRESETS.find((p) => p.id === outputPresetId)?.label}</strong>. Re-encode:
                  </span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                    {ENCODING_PRESETS.map((p, idx) => (
                      <button
                        key={p.id}
                        className="btn btn-sm"
                        onClick={() => setReencodePresetIndex(idx)}
                        style={{
                          backgroundColor: reencodePresetIndex === idx ? `${p.accent}22` : '#161616',
                          color: reencodePresetIndex === idx ? p.accent : '#888',
                          border: `1px solid ${reencodePresetIndex === idx ? p.accent : '#282828'}`,
                        }}
                      >
                        {p.label}
                      </button>
                    ))}
                    <button className="btn btn-secondary btn-sm" onClick={handleReencode}>
                      <RefreshCw size={12} />
                      Run
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Error Recovery Actions */}
          {phase === 'error' && (
            <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap' }}>
              {hasRawCapture && (
                <button
                  className="btn"
                  onClick={handleRetryEncode}
                  style={{ backgroundColor: '#f43f5e', color: '#fff' }}
                >
                  <RefreshCw size={15} />
                  Retry MP4 Encode
                </button>
              )}
              {hasWebmFallback && (
                <button className="btn btn-secondary" onClick={handleDownloadFallbackWebm}>
                  <Download size={15} />
                  Download Raw WebM
                </button>
              )}
              <button className="btn btn-secondary" onClick={handleNewRecording}>
                <RotateCcw size={15} />
                Back to Ready
              </button>
            </div>
          )}
        </div>

        {/* RIGHT COLUMN: Sliders & Capture Controls */}
        <div
          className="card"
          style={{
            backgroundColor: '#121212',
            border: '1px solid #222',
            borderRadius: '18px',
            display: 'flex',
            flexDirection: 'column',
            gap: '1.25rem',
          }}
        >
          {/* 1. Primary Action Buttons */}
          <div style={{ display: 'flex', gap: '0.65rem' }}>
            {!isRecordingActive ? (
              <button
                className="btn"
                onClick={handleStart}
                disabled={phase === 'encoding'}
                style={{
                  width: '100%',
                  padding: '0.8rem 1rem',
                  backgroundColor: '#f43f5e',
                  color: '#ffffff',
                  fontSize: '0.94rem',
                  boxShadow: '0 6px 20px rgba(244, 63, 94, 0.35)',
                  opacity: phase === 'encoding' ? 0.5 : 1,
                }}
              >
                <Video size={18} />
                {phase === 'done' ? 'Start Another Recording' : 'Start Recording'}
              </button>
            ) : (
              <>
                <button
                  className="btn btn-secondary"
                  onClick={handleTogglePause}
                  style={{ flex: 1, padding: '0.78rem 1rem' }}
                >
                  {phase === 'paused' ? <Play size={16} /> : <Pause size={16} />}
                  {phase === 'paused' ? 'Resume' : 'Pause'}
                </button>
                <button
                  className="btn"
                  onClick={handleStop}
                  style={{
                    flex: 1,
                    padding: '0.78rem 1rem',
                    backgroundColor: '#f43f5e',
                    color: '#ffffff',
                    boxShadow: '0 4px 16px rgba(244, 63, 94, 0.35)',
                  }}
                >
                  <Square size={15} fill="#ffffff" />
                  Stop &amp; Encode
                </button>
              </>
            )}
          </div>

          {notice && (
            <div style={{ fontSize: '0.78rem', color: '#94a3b8', background: '#0e0e0e', border: '1px solid #222', borderRadius: '8px', padding: '0.5rem 0.7rem' }}>
              {notice}
            </div>
          )}

          {errorMsg && phase === 'idle' && (
            <div style={{ fontSize: '0.78rem', color: '#fca5a5', background: 'rgba(239, 68, 68, 0.1)', border: '1px solid rgba(239, 68, 68, 0.3)', borderRadius: '8px', padding: '0.5rem 0.7rem' }}>
              {errorMsg}
            </div>
          )}

          {/* 2. CPU Usage / FFmpeg Encoding Preset Slider */}
          <div
            style={{
              backgroundColor: '#0c0c0c',
              border: '1px solid #1f1f1f',
              borderRadius: '12px',
              padding: '0.95rem',
              display: 'flex',
              flexDirection: 'column',
              gap: '0.65rem',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', fontSize: '0.84rem', fontWeight: 700 }}>
                <Cpu size={15} color={preset.accent} />
                <span>Encoding &amp; CPU Usage</span>
              </div>
              <span
                style={{
                  fontSize: '0.72rem',
                  fontWeight: 700,
                  color: preset.accent,
                  backgroundColor: `${preset.accent}1f`,
                  border: `1px solid ${preset.accent}55`,
                  borderRadius: '9999px',
                  padding: '0.18rem 0.55rem',
                }}
              >
                {preset.label} · {preset.cpuLabel}
              </span>
            </div>

            <input
              type="range"
              min="0"
              max="2"
              step="1"
              value={presetIndex}
              disabled={isRecordingActive || phase === 'encoding'}
              onChange={(e) => setPresetIndex(parseInt(e.target.value, 10))}
              className="timelapse-range"
              style={{ '--slider-accent': preset.accent }}
              aria-label="Encoding speed and CPU usage slider"
            />

            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.7rem', color: '#777' }}>
              {ENCODING_PRESETS.map((item, idx) => (
                <button
                  key={item.id}
                  type="button"
                  disabled={isRecordingActive || phase === 'encoding'}
                  onClick={() => setPresetIndex(idx)}
                  style={{
                    background: 'none',
                    border: 'none',
                    padding: 0,
                    cursor: isRecordingActive || phase === 'encoding' ? 'not-allowed' : 'pointer',
                    color: presetIndex === idx ? item.accent : '#777',
                    fontWeight: presetIndex === idx ? 700 : 500,
                    fontSize: '0.71rem',
                  }}
                >
                  {item.label} ({item.cpuLabel.split(' ')[0]})
                </button>
              ))}
            </div>

            <p style={{ fontSize: '0.74rem', color: 'var(--text-secondary)', lineHeight: 1.4 }}>
              {preset.summary}
            </p>
            <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap', fontSize: '0.68rem', color: '#888' }}>
              <span style={{ background: '#161616', border: '1px solid #262626', borderRadius: '6px', padding: '0.15rem 0.45rem' }}>
                x264: {preset.ffmpegPreset}
              </span>
              <span style={{ background: '#161616', border: '1px solid #262626', borderRadius: '6px', padding: '0.15rem 0.45rem' }}>
                CRF {preset.crf}
              </span>
              <span style={{ background: '#161616', border: '1px solid #262626', borderRadius: '6px', padding: '0.15rem 0.45rem' }}>
                Max {preset.maxHeight}p
              </span>
            </div>
          </div>

          {/* 3. Timelapse Speed Slider */}
          <div
            style={{
              backgroundColor: '#0c0c0c',
              border: '1px solid #1f1f1f',
              borderRadius: '12px',
              padding: '0.95rem',
              display: 'flex',
              flexDirection: 'column',
              gap: '0.65rem',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', fontSize: '0.84rem', fontWeight: 700 }}>
                <Gauge size={15} color="#38bdf8" />
                <span>Timelapse Speed</span>
              </div>
              <span
                style={{
                  fontSize: '0.78rem',
                  fontWeight: 800,
                  color: '#38bdf8',
                  backgroundColor: 'rgba(56, 189, 248, 0.14)',
                  border: '1px solid rgba(56, 189, 248, 0.4)',
                  borderRadius: '9999px',
                  padding: '0.18rem 0.6rem',
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                {speed}x
              </span>
            </div>

            <input
              type="range"
              min="0"
              max={TIMELAPSE_SPEEDS.length - 1}
              step="1"
              value={speedIndex}
              disabled={isRecordingActive || phase === 'encoding'}
              onChange={(e) => setSpeedIndex(parseInt(e.target.value, 10))}
              className="timelapse-range"
              style={{ '--slider-accent': '#38bdf8' }}
              aria-label="Timelapse speed slider"
            />

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(9, minmax(0, 1fr))',
                gap: '2px',
                textAlign: 'center',
              }}
            >
              {TIMELAPSE_SPEEDS.map((s, idx) => (
                <button
                  key={s}
                  type="button"
                  disabled={isRecordingActive || phase === 'encoding'}
                  onClick={() => setSpeedIndex(idx)}
                  style={{
                    background: 'none',
                    border: 'none',
                    padding: '2px 0',
                    cursor: isRecordingActive || phase === 'encoding' ? 'not-allowed' : 'pointer',
                    fontSize: '0.64rem',
                    fontWeight: speedIndex === idx ? 800 : 500,
                    color: speedIndex === idx ? '#38bdf8' : '#666',
                    fontVariantNumeric: 'tabular-nums',
                  }}
                >
                  {s}x
                </button>
              ))}
            </div>

            {/* Adaptive Recording Strategy Summary */}
            <div
              style={{
                marginTop: '0.2rem',
                padding: '0.65rem 0.75rem',
                borderRadius: '8px',
                backgroundColor: '#141414',
                border: '1px solid #232323',
                display: 'flex',
                flexDirection: 'column',
                gap: '0.28rem',
                fontSize: '0.73rem',
                color: 'var(--text-secondary)',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>Capture mode</span>
                <strong style={{ color: '#e5e5e5' }}>
                  {captureMode === 'continuous' ? 'Continuous Video (MediaRecorder)' : `Snapshot every ${formatInterval(snapshotIntervalMs)}`}
                </strong>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>Output playback</span>
                <strong style={{ color: '#e5e5e5' }}>{OUTPUT_FPS} fps H.264 MP4</strong>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>10 min recording →</span>
                <strong style={{ color: '#38bdf8' }}>
                  {exampleOutputSec < 60
                    ? `${exampleOutputSec.toFixed(exampleOutputSec < 10 ? 1 : 0)}s video`
                    : `${formatDuration(exampleOutputSec)} video`}
                </strong>
              </div>
            </div>
          </div>

          {isRecordingActive && (
            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', textAlign: 'center' }}>
              Sliders are locked while recording. Stop recording to change speed or CPU profile.
            </div>
          )}

          {!isRecordingActive && (
            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', lineHeight: 1.45 }}>
              Tip: Speeds <strong style={{ color: '#bbb' }}>10x–500x</strong> automatically switch to timed snapshots using a background worker timer for minimal CPU &amp; RAM usage even across long sessions.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
