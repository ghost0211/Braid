import { afterEach, describe, expect, test, vi } from "vitest";
import {
  bytesToBase64,
  computeWaveformBars,
  createVoiceRecorder,
  encodeAudioToWav16kMono,
  encodeWavPcm16,
  formatRecordingDuration,
  insertTranscribedText,
  resampleLinear,
  TARGET_SAMPLE_RATE,
  type VoiceRecorderError,
} from "./voice-recorder";

function readAscii(view: DataView, start: number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += String.fromCharCode(view.getUint8(start + i));
  }
  return out;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("voice-recorder DSP, WAV encoding, and text insertion", () => {
  test("encodeWavPcm16 emits valid 16 kHz mono 16-bit PCM WAV header and clamped samples", () => {
    const samples = new Float32Array([-1.5, -1, -0.5, 0, 0.5, 1, 1.5]);
    const wav = encodeWavPcm16(samples, TARGET_SAMPLE_RATE);
    expect(wav.byteLength).toBe(44 + samples.length * 2);

    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    expect(readAscii(view, 0, 4)).toBe("RIFF");
    expect(view.getUint32(4, true)).toBe(36 + samples.length * 2);
    expect(readAscii(view, 8, 4)).toBe("WAVE");
    expect(readAscii(view, 12, 4)).toBe("fmt ");
    expect(view.getUint32(16, true)).toBe(16);
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(1); // Mono
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint32(28, true)).toBe(32_000); // ByteRate = 16000 * 1 * 2
    expect(view.getUint16(32, true)).toBe(2); // BlockAlign
    expect(view.getUint16(34, true)).toBe(16); // BitsPerSample
    expect(readAscii(view, 36, 4)).toBe("data");
    expect(view.getUint32(40, true)).toBe(samples.length * 2);

    expect(view.getInt16(44, true)).toBe(-32768);
    expect(view.getInt16(46, true)).toBe(-32768);
    expect(view.getInt16(48, true)).toBe(-16384);
    expect(view.getInt16(50, true)).toBe(0);
    expect(view.getInt16(52, true)).toBe(16384);
    expect(view.getInt16(54, true)).toBe(32767);
    expect(view.getInt16(56, true)).toBe(32767);
  });

  test("resampleLinear accurately downsamples 48 kHz and 44.1 kHz sine waves to 16 kHz", () => {
    const durationSec = 0.25;
    const freqHz = 440;
    const srcRate = 48_000;
    const srcLen = Math.round(srcRate * durationSec);
    const input = new Float32Array(srcLen);
    for (let i = 0; i < srcLen; i += 1) {
      input[i] = Math.sin((2 * Math.PI * freqHz * i) / srcRate);
    }

    const down = resampleLinear(input, srcRate, TARGET_SAMPLE_RATE);
    expect(down.length).toBe(Math.round(TARGET_SAMPLE_RATE * durationSec));

    // Verify 440 Hz sine phase & amplitude match theoretical 16 kHz sine within tight tolerance.
    let maxErr = 0;
    for (let i = 0; i < down.length - 1; i += 1) {
      const expected = Math.sin(
        (2 * Math.PI * freqHz * i) / TARGET_SAMPLE_RATE,
      );
      maxErr = Math.max(maxErr, Math.abs(down[i] - expected));
    }
    expect(maxErr).toBeLessThan(0.01);

    // Non-integer ratio (44.1 kHz -> 16 kHz) preserves duration and amplitude bounds.
    const src44 = new Float32Array(4410);
    for (let i = 0; i < src44.length; i += 1) {
      src44[i] = Math.sin((2 * Math.PI * 200 * i) / 44_100);
    }
    const down44 = resampleLinear(src44, 44_100, TARGET_SAMPLE_RATE);
    expect(down44.length).toBe(1600);
    for (let i = 0; i < down44.length; i += 1) {
      expect(Math.abs(down44[i])).toBeLessThanOrEqual(1.0001);
    }

    // Identity rate returns a detached copy.
    const same = resampleLinear(
      new Float32Array([0.25, -0.25]),
      16_000,
      16_000,
    );
    expect(Array.from(same)).toEqual([0.25, -0.25]);
    expect(resampleLinear(new Float32Array(0), 48_000, 16_000).length).toBe(0);
  });

  test("encodeAudioToWav16kMono + bytesToBase64 produces decodable RIFF/WAVE payload", () => {
    const chunkA = new Float32Array(480).fill(0.2);
    const chunkB = new Float32Array(480).fill(-0.2);
    const wav = encodeAudioToWav16kMono([chunkA, chunkB], 48_000);
    const b64 = bytesToBase64(wav);
    const decoded = atob(b64);
    expect(decoded.slice(0, 4)).toBe("RIFF");
    expect(decoded.slice(8, 12)).toBe("WAVE");
    // 960 samples @ 48 kHz -> 320 samples @ 16 kHz -> 44 + 640 bytes
    expect(decoded.length).toBe(44 + 320 * 2);
  });

  test("computeWaveformBars and formatRecordingDuration produce expected values", () => {
    const silence = new Uint8Array(128).fill(128);
    expect(computeWaveformBars(silence, 8)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);

    const loud = new Uint8Array(128).map((_, idx) => (idx % 2 === 0 ? 255 : 0));
    const bars = computeWaveformBars(loud, 6);
    expect(bars).toHaveLength(6);
    expect(bars.every((level) => level > 0.8 && level <= 1)).toBe(true);

    expect(formatRecordingDuration(0)).toBe("00:00");
    expect(formatRecordingDuration(8)).toBe("00:08");
    expect(formatRecordingDuration(65)).toBe("01:05");
    expect(formatRecordingDuration(180)).toBe("03:00");
  });

  test("insertTranscribedText preserves existing draft and inserts smartly at cursor or end", () => {
    expect(insertTranscribedText("", "你好世界")).toEqual({
      text: "你好世界",
      caret: 4,
    });
    expect(insertTranscribedText("已有草稿：", "请补充测试")).toEqual({
      text: "已有草稿：请补充测试",
      caret: 10,
    });
    expect(insertTranscribedText("Review auth", "middleware")).toEqual({
      text: "Review auth middleware",
      caret: 22,
    });
    expect(insertTranscribedText("Hello world", "beautiful", 6, 6)).toEqual({
      text: "Hello beautiful world",
      caret: 15,
    });
    expect(insertTranscribedText("Keep [replace] tail", "new", 5, 14)).toEqual({
      text: "Keep new tail",
      caret: 8,
    });
  });

  test("createVoiceRecorder captures PCM via mocked MediaDevices/AudioContext and stops tracks", async () => {
    const stopTrack = vi.fn();
    const mockStream = {
      getTracks: () => [{ stop: stopTrack }],
    } as unknown as MediaStream;

    const getUserMedia = vi.fn().mockResolvedValue(mockStream);
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia },
    });

    const handlerHolder: {
      fn:
        | ((event: {
            inputBuffer: { getChannelData: (c: number) => Float32Array };
          }) => void)
        | null;
    } = { fn: null };
    const closeCtx = vi.fn().mockResolvedValue(undefined);

    class MockAudioContext {
      sampleRate = 48_000;
      state = "running";
      destination = {};
      createMediaStreamSource() {
        return { connect: vi.fn(), disconnect: vi.fn() };
      }
      createAnalyser() {
        return {
          fftSize: 256,
          smoothingTimeConstant: 0.65,
          connect: vi.fn(),
          disconnect: vi.fn(),
          getByteTimeDomainData: (arr: Uint8Array) => arr.fill(160),
        };
      }
      createScriptProcessor() {
        return {
          connect: vi.fn(),
          disconnect: vi.fn(),
          set onaudioprocess(fn:
            | ((event: {
                inputBuffer: { getChannelData: (c: number) => Float32Array };
              }) => void)
            | null,) {
            handlerHolder.fn = fn;
          },
          get onaudioprocess() {
            return handlerHolder.fn;
          },
        };
      }
      createGain() {
        return { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
      }
      close = closeCtx;
    }
    vi.stubGlobal("AudioContext", MockAudioContext);

    const levelsSeen: number[][] = [];
    const recorder = createVoiceRecorder({
      onLevels: (lv) => levelsSeen.push(lv),
    });

    await recorder.start();
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true });
    expect(recorder.isRecording()).toBe(true);
    expect(levelsSeen.length).toBeGreaterThan(0);

    // Simulate one captured audio frame from microphone.
    handlerHolder.fn?.({
      inputBuffer: {
        getChannelData: () => new Float32Array(480).fill(0.25),
      },
    });

    const result = await recorder.stop();
    expect(recorder.isRecording()).toBe(false);
    expect(stopTrack).toHaveBeenCalledTimes(1);
    expect(closeCtx).toHaveBeenCalledTimes(1);
    expect(result.sampleRate).toBe(16_000);
    expect(atob(result.wavBase64).slice(0, 4)).toBe("RIFF");
    expect(atob(result.wavBase64).slice(8, 12)).toBe("WAVE");
  });

  test("createVoiceRecorder classifies permissionDenied and noDevice errors", async () => {
    const denied = Object.assign(new Error("Permission denied"), {
      name: "NotAllowedError",
    });
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn().mockRejectedValue(denied) },
    });
    vi.stubGlobal("AudioContext", class {});

    const recorder = createVoiceRecorder();
    await expect(recorder.start()).rejects.toMatchObject({
      name: "VoiceRecorderError",
      code: "permissionDenied",
    } satisfies Partial<VoiceRecorderError>);

    const missing = Object.assign(new Error("No mic"), {
      name: "NotFoundError",
    });
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn().mockRejectedValue(missing) },
    });
    await expect(recorder.start()).rejects.toMatchObject({
      code: "noDevice",
    });
  });
});
