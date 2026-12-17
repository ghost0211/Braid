import type { VoiceConfig } from "@braid/protocol-ts";

/** Target sample rate expected by both OpenAI Whisper API and whisper.cpp (16 kHz mono). */
export const TARGET_SAMPLE_RATE = 16_000;
/** Hard upper bound for a single continuous voice recording (3 minutes). */
export const MAX_RECORDING_SECONDS = 180;
/** Number of visual bars shown in the compact recording waveform capsule. */
export const DEFAULT_WAVEFORM_BARS = 12;

export type VoiceRecorderErrorCode =
  | "unsupported"
  | "permissionDenied"
  | "noDevice"
  | "emptyAudio"
  | "captureFailed";

/** Typed error surfaced by the browser microphone recorder. */
export class VoiceRecorderError extends Error {
  readonly code: VoiceRecorderErrorCode;

  constructor(code: VoiceRecorderErrorCode, message?: string) {
    super(message ?? code);
    this.name = "VoiceRecorderError";
    this.code = code;
  }
}

export interface VoiceRecordingResult {
  wavBytes: Uint8Array;
  wavBase64: string;
  durationMs: number;
  sampleRate: number;
}

export interface VoiceRecorderOptions {
  maxDurationSec?: number;
  barCount?: number;
  onLevels?: (levels: number[]) => void;
  onElapsed?: (seconds: number) => void;
  onMaxDuration?: () => void;
}

export interface VoiceRecorder {
  start(): Promise<void>;
  stop(): Promise<VoiceRecordingResult>;
  cancel(): void;
  isRecording(): boolean;
}

type VoiceConfigListener = (config: VoiceConfig) => void;
const voiceConfigListeners = new Set<VoiceConfigListener>();

/** Subscribes to in-app voice config updates emitted by VoiceSettingsSection. */
export function subscribeVoiceConfig(
  listener: VoiceConfigListener,
): () => void {
  voiceConfigListeners.add(listener);
  return () => {
    voiceConfigListeners.delete(listener);
  };
}

/** Broadcasts a persisted VoiceConfig update to mounted composer controls. */
export function notifyVoiceConfigChanged(config: VoiceConfig): void {
  for (const listener of voiceConfigListeners) {
    listener(config);
  }
}

/** Concatenates recorded Float32 PCM chunks into a single contiguous buffer. */
export function mergeFloat32Chunks(
  chunks: readonly Float32Array[],
): Float32Array {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.length;
  }
  const merged = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

/**
 * Resamples mono Float32 PCM samples from `sourceRate` to `targetRate`
 * using linear interpolation (zero external dependencies).
 */
export function resampleLinear(
  samples: Float32Array,
  sourceRate: number,
  targetRate: number,
): Float32Array {
  if (samples.length === 0) return new Float32Array(0);
  if (
    !Number.isFinite(sourceRate) ||
    !Number.isFinite(targetRate) ||
    sourceRate <= 0 ||
    targetRate <= 0
  ) {
    throw new RangeError("Sample rates must be positive finite numbers");
  }
  if (sourceRate === targetRate) {
    return new Float32Array(samples);
  }

  const ratio = sourceRate / targetRate;
  const outputLength = Math.max(1, Math.round(samples.length / ratio));
  const output = new Float32Array(outputLength);

  if (outputLength === 1) {
    output[0] = samples[0];
    return output;
  }

  const maxIndex = samples.length - 1;
  for (let i = 0; i < outputLength; i += 1) {
    const srcPos = i * ratio;
    const left = Math.min(maxIndex, Math.floor(srcPos));
    const right = Math.min(maxIndex, left + 1);
    const frac = srcPos - left;
    output[i] = samples[left] * (1 - frac) + samples[right] * frac;
  }
  return output;
}

/**
 * Encodes mono Float32 PCM samples (`[-1, 1]`) as a standard 44-byte header
 * 16-bit signed little-endian PCM WAV (`RIFF....WAVE`).
 */
export function encodeWavPcm16(
  samples: Float32Array,
  sampleRate = TARGET_SAMPLE_RATE,
): Uint8Array {
  const numChannels = 1;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataByteLength = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(buffer);

  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataByteLength, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // AudioFormat = 1 (PCM)
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(view, 36, "data");
  view.setUint32(40, dataByteLength, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    const pcm =
      clamped < 0
        ? Math.max(-32768, Math.round(clamped * 0x8000))
        : Math.min(32767, Math.round(clamped * 0x7fff));
    view.setInt16(offset, pcm, true);
    offset += 2;
  }

  return new Uint8Array(buffer);
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

/** Merges captured PCM chunks, resamples to 16 kHz mono, and encodes PCM16 WAV bytes. */
export function encodeAudioToWav16kMono(
  chunks: readonly Float32Array[],
  sourceSampleRate: number,
): Uint8Array {
  const merged = mergeFloat32Chunks(chunks);
  const resampled = resampleLinear(
    merged,
    sourceSampleRate,
    TARGET_SAMPLE_RATE,
  );
  return encodeWavPcm16(resampled, TARGET_SAMPLE_RATE);
}

/** Encodes a byte buffer to Base64 in safe chunks without call-stack overflow. */
export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    let binary = "";
    for (let j = 0; j < slice.length; j += 1) {
      binary += String.fromCharCode(slice[j]);
    }
    parts.push(binary);
  }
  return btoa(parts.join(""));
}

/** Computes normalized `[0..1]` amplitude bars from time-domain audio data. */
export function computeWaveformBars(
  samples: Uint8Array | Float32Array,
  barCount = DEFAULT_WAVEFORM_BARS,
): number[] {
  const count = Math.max(1, Math.floor(barCount));
  if (samples.length === 0) {
    return Array.from({ length: count }, () => 0);
  }
  const bucketSize = Math.max(1, Math.floor(samples.length / count));
  const bars: number[] = [];
  const isByte = samples instanceof Uint8Array;

  for (let i = 0; i < count; i += 1) {
    const start = i * bucketSize;
    const end =
      i === count - 1
        ? samples.length
        : Math.min(samples.length, start + bucketSize);
    let sumSq = 0;
    let n = 0;
    for (let j = start; j < end; j += 1) {
      const normalized = isByte ? (samples[j] - 128) / 128 : samples[j];
      sumSq += normalized * normalized;
      n += 1;
    }
    const rms = n > 0 ? Math.sqrt(sumSq / n) : 0;
    // Slight non-linear gain so normal speaking volume animates visibly without pegging.
    const level = Math.min(1, Math.max(0, Math.sqrt(rms * 3.2)));
    bars.push(Number(level.toFixed(3)));
  }
  return bars;
}

/** Formats elapsed recording seconds as `MM:SS` (e.g. `00:08`). */
export function formatRecordingDuration(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

/**
 * Inserts transcribed text into an existing draft at `[selectionStart, selectionEnd]`
 * (or appends at the end when omitted) without clobbering existing content.
 */
export function insertTranscribedText(
  currentText: string,
  transcribed: string,
  selectionStart?: number | null,
  selectionEnd?: number | null,
): { text: string; caret: number } {
  const clean = transcribed.trim();
  if (!clean) {
    const fallbackCaret =
      typeof selectionEnd === "number"
        ? Math.max(0, Math.min(currentText.length, selectionEnd))
        : currentText.length;
    return { text: currentText, caret: fallbackCaret };
  }

  const hasRange =
    typeof selectionStart === "number" &&
    Number.isFinite(selectionStart) &&
    selectionStart >= 0 &&
    selectionStart <= currentText.length;

  const start = hasRange ? Math.floor(selectionStart) : currentText.length;
  const end =
    hasRange &&
    typeof selectionEnd === "number" &&
    Number.isFinite(selectionEnd) &&
    selectionEnd >= start &&
    selectionEnd <= currentText.length
      ? Math.floor(selectionEnd)
      : start;

  const before = currentText.slice(0, start);
  const after = currentText.slice(end);

  const needsLeadingSpace =
    before.length > 0 &&
    !/[\s([{（【「『]$/.test(before) &&
    /[A-Za-z0-9.,!?;:)]$/.test(before) &&
    /^[A-Za-z0-9]/.test(clean);

  const needsTrailingSpace =
    after.length > 0 &&
    !/^[\s)\]}）】」』.,!?;:，。！？、；：]/.test(after) &&
    /[A-Za-z0-9]$/.test(clean) &&
    /^[A-Za-z0-9]/.test(after);

  const prefix = needsLeadingSpace ? " " : "";
  const suffix = needsTrailingSpace ? " " : "";
  const nextText = `${before}${prefix}${clean}${suffix}${after}`;
  const caret = before.length + prefix.length + clean.length;

  return { text: nextText, caret };
}

function classifyMediaError(failure: unknown): VoiceRecorderError {
  if (failure instanceof VoiceRecorderError) return failure;
  const name =
    failure && typeof failure === "object" && "name" in failure
      ? String((failure as { name: unknown }).name)
      : "";
  const message =
    failure instanceof Error
      ? failure.message
      : failure && typeof failure === "object" && "message" in failure
        ? String((failure as { message: unknown }).message)
        : String(failure);

  if (
    name === "NotAllowedError" ||
    name === "PermissionDeniedError" ||
    name === "SecurityError"
  ) {
    return new VoiceRecorderError("permissionDenied", message);
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return new VoiceRecorderError("noDevice", message);
  }
  return new VoiceRecorderError("captureFailed", message);
}

type AudioContextCtor = typeof AudioContext;

function resolveAudioContextCtor(): AudioContextCtor | null {
  if (typeof globalThis === "undefined") return null;
  const scope = globalThis as unknown as {
    AudioContext?: AudioContextCtor;
    webkitAudioContext?: AudioContextCtor;
  };
  return scope.AudioContext ?? scope.webkitAudioContext ?? null;
}

/** Creates a browser microphone recorder backed by Web Audio API + 16 kHz mono WAV encoder. */
export function createVoiceRecorder(
  options: VoiceRecorderOptions = {},
): VoiceRecorder {
  const maxDurationSec = options.maxDurationSec ?? MAX_RECORDING_SECONDS;
  const barCount = options.barCount ?? DEFAULT_WAVEFORM_BARS;

  let active = false;
  let startedAt = 0;
  let sourceSampleRate = TARGET_SAMPLE_RATE;
  let stream: MediaStream | null = null;
  let audioContext: AudioContext | null = null;
  let sourceNode: MediaStreamAudioSourceNode | null = null;
  let analyserNode: AnalyserNode | null = null;
  let processorNode: ScriptProcessorNode | null = null;
  let silentGain: GainNode | null = null;
  let chunks: Float32Array[] = [];
  let levelTimer: number | null = null;
  let elapsedTimer: number | null = null;
  let maxTriggered = false;
  let lastElapsedSec = -1;

  function teardown() {
    active = false;
    if (levelTimer !== null) {
      window.clearInterval(levelTimer);
      levelTimer = null;
    }
    if (elapsedTimer !== null) {
      window.clearInterval(elapsedTimer);
      elapsedTimer = null;
    }
    try {
      if (processorNode) {
        processorNode.onaudioprocess = null;
        processorNode.disconnect();
      }
    } catch {
      // Ignore disconnect errors during teardown.
    }
    try {
      analyserNode?.disconnect();
    } catch {
      // Ignore disconnect errors during teardown.
    }
    try {
      sourceNode?.disconnect();
    } catch {
      // Ignore disconnect errors during teardown.
    }
    try {
      silentGain?.disconnect();
    } catch {
      // Ignore disconnect errors during teardown.
    }
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track stop errors.
        }
      }
    }
    const ctx = audioContext;
    stream = null;
    audioContext = null;
    sourceNode = null;
    analyserNode = null;
    processorNode = null;
    silentGain = null;
    if (ctx && typeof ctx.close === "function" && ctx.state !== "closed") {
      void Promise.resolve(ctx.close()).catch(() => {});
    }
  }

  return {
    isRecording: () => active,

    async start() {
      if (active) return;
      if (
        typeof navigator === "undefined" ||
        !navigator.mediaDevices ||
        typeof navigator.mediaDevices.getUserMedia !== "function"
      ) {
        throw new VoiceRecorderError("unsupported");
      }
      const Ctor = resolveAudioContextCtor();
      if (!Ctor) {
        throw new VoiceRecorderError("unsupported");
      }

      let acquired: MediaStream;
      try {
        acquired = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (failure) {
        throw classifyMediaError(failure);
      }

      try {
        const ctx = new Ctor();
        if (ctx.state === "suspended" && typeof ctx.resume === "function") {
          await ctx.resume();
        }
        stream = acquired;
        audioContext = ctx;
        sourceSampleRate = ctx.sampleRate || TARGET_SAMPLE_RATE;
        chunks = [];
        startedAt = Date.now();
        maxTriggered = false;
        lastElapsedSec = 0;

        const source = ctx.createMediaStreamSource(acquired);
        sourceNode = source;

        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.65;
        analyserNode = analyser;
        source.connect(analyser);

        active = true;

        if (typeof ctx.createScriptProcessor === "function") {
          const processor = ctx.createScriptProcessor(4096, 1, 1);
          const gain = ctx.createGain();
          gain.gain.value = 0;
          processor.onaudioprocess = (event) => {
            if (!active) return;
            const channel = event.inputBuffer.getChannelData(0);
            if (channel.length > 0) {
              chunks.push(new Float32Array(channel));
            }
          };
          source.connect(processor);
          processor.connect(gain);
          gain.connect(ctx.destination);
          processorNode = processor;
          silentGain = gain;
        }

        options.onElapsed?.(0);
        options.onLevels?.(Array.from({ length: barCount }, () => 0.08));

        const timeDomain = new Uint8Array(analyser.fftSize);
        levelTimer = window.setInterval(() => {
          if (!active || !analyserNode) return;
          analyserNode.getByteTimeDomainData(timeDomain);
          options.onLevels?.(computeWaveformBars(timeDomain, barCount));
        }, 65);

        elapsedTimer = window.setInterval(() => {
          if (!active) return;
          const elapsedSec = Math.floor((Date.now() - startedAt) / 1000);
          if (elapsedSec !== lastElapsedSec) {
            lastElapsedSec = elapsedSec;
            options.onElapsed?.(elapsedSec);
          }
          if (elapsedSec >= maxDurationSec && !maxTriggered) {
            maxTriggered = true;
            options.onMaxDuration?.();
          }
        }, 200);
      } catch (failure) {
        for (const track of acquired.getTracks()) {
          try {
            track.stop();
          } catch {
            // Ignore track cleanup error.
          }
        }
        teardown();
        throw classifyMediaError(failure);
      }
    },

    async stop() {
      if (!active) {
        throw new VoiceRecorderError("emptyAudio");
      }
      const elapsedMs = Math.max(0, Date.now() - startedAt);
      const captured = chunks;
      const rate = sourceSampleRate;
      chunks = [];
      teardown();

      const merged = mergeFloat32Chunks(captured);
      if (merged.length === 0) {
        throw new VoiceRecorderError("emptyAudio");
      }

      const wavBytes = encodeAudioToWav16kMono([merged], rate);
      const wavBase64 = bytesToBase64(wavBytes);
      return {
        wavBytes,
        wavBase64,
        durationMs: elapsedMs,
        sampleRate: TARGET_SAMPLE_RATE,
      };
    },

    cancel() {
      chunks = [];
      teardown();
    },
  };
}
