import { Check, LoaderCircle, Mic, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Tooltip, toast } from "../../components/ui";
import { useT } from "../../i18n";
import { api } from "../../lib/ipc";
import { promptError } from "./prompt";
import {
  createVoiceRecorder,
  DEFAULT_WAVEFORM_BARS,
  formatRecordingDuration,
  MAX_RECORDING_SECONDS,
  subscribeVoiceConfig,
  type VoiceRecorder,
  VoiceRecorderError,
} from "./voice-recorder";

export interface VoiceSelectionSnapshot {
  start: number | null;
  end: number | null;
}

export interface VoiceInputButtonProps {
  disabled?: boolean;
  onTranscript: (text: string, selection: VoiceSelectionSnapshot) => void;
  onVoiceError?: (message: string | null) => void;
}

type VoicePhase = "idle" | "recording" | "transcribing";

const WAVEFORM_SLOTS: readonly string[] = Array.from(
  { length: DEFAULT_WAVEFORM_BARS },
  (_, index) => `voice-bar-${index}`,
);
const IDLE_BARS: readonly number[] = WAVEFORM_SLOTS.map(() => 0.14);

function prefersReducedMotion(): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Compact composer voice-input trigger, live waveform capsule, and transcription status pill. */
export function VoiceInputButton({
  disabled = false,
  onTranscript,
  onVoiceError,
}: VoiceInputButtonProps) {
  const t = useT();
  const [enabled, setEnabled] = useState(true);
  const [phase, setPhase] = useState<VoicePhase>("idle");
  const [elapsedSec, setElapsedSec] = useState(0);
  const [levels, setLevels] = useState<readonly number[]>(IDLE_BARS);

  const rootRef = useRef<HTMLDivElement>(null);
  const recorderRef = useRef<VoiceRecorder | null>(null);
  const selectionRef = useRef<VoiceSelectionSnapshot>({
    start: null,
    end: null,
  });
  const phaseRef = useRef<VoicePhase>("idle");
  const mountedRef = useRef(true);
  const finishingRef = useRef(false);

  phaseRef.current = phase;

  useEffect(() => {
    mountedRef.current = true;
    let active = true;
    void api
      .voiceConfigGet()
      .then((config) => {
        if (active) setEnabled(config.enabled);
      })
      .catch(() => {
        // Keep default visibility if initial config fetch fails.
      });
    const unsubscribe = subscribeVoiceConfig((config) => {
      setEnabled(config.enabled);
    });
    return () => {
      active = false;
      mountedRef.current = false;
      unsubscribe();
      recorderRef.current?.cancel();
      recorderRef.current = null;
    };
  }, []);

  const reportVoiceError = useCallback(
    (message: string) => {
      onVoiceError?.(message);
      toast(message, "error");
    },
    [onVoiceError],
  );

  const mapRecorderError = useCallback(
    (failure: unknown): string => {
      if (failure instanceof VoiceRecorderError) {
        switch (failure.code) {
          case "unsupported":
            return t("voice.error.unsupported");
          case "permissionDenied":
            return t("voice.error.permissionDenied");
          case "noDevice":
            return t("voice.error.noDevice");
          case "emptyAudio":
            return t("voice.error.emptyAudio");
          case "captureFailed":
            return t("voice.error.captureFailed", {
              error: failure.message || promptError(failure),
            });
        }
      }
      return t("voice.error.captureFailed", { error: promptError(failure) });
    },
    [t],
  );

  const captureTextareaSelection = useCallback(() => {
    const editorEl = rootRef.current?.closest(".prompt-editor");
    const textarea = editorEl?.querySelector<HTMLTextAreaElement>(
      "[data-braid-composer-input]",
    );
    if (!textarea) {
      selectionRef.current = { start: null, end: null };
      return;
    }
    const isFocused = document.activeElement === textarea;
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    if (isFocused || start > 0 || end > 0) {
      selectionRef.current = { start, end };
    } else {
      selectionRef.current = { start: null, end: null };
    }
  }, []);

  const stopAndTranscribe = useCallback(
    async (triggeredByMaxDuration = false) => {
      if (finishingRef.current) return;
      const recorder = recorderRef.current;
      if (!recorder?.isRecording()) return;
      finishingRef.current = true;
      recorderRef.current = null;

      if (triggeredByMaxDuration) {
        toast(t("voice.maxDurationReached"), "info");
      }
      if (mountedRef.current) {
        setPhase("transcribing");
      }

      try {
        const recorded = await recorder.stop();
        const result = await api.voiceTranscribe({
          audioWavBase64: recorded.wavBase64,
        });
        if (!mountedRef.current) return;
        const cleanText = result.text.trim();
        if (!cleanText) {
          toast(t("voice.emptyResult"), "info");
        } else {
          onVoiceError?.(null);
          onTranscript(cleanText, selectionRef.current);
        }
      } catch (failure) {
        if (!mountedRef.current) return;
        if (failure instanceof VoiceRecorderError) {
          reportVoiceError(mapRecorderError(failure));
        } else {
          const code =
            failure && typeof failure === "object" && "code" in failure
              ? String((failure as { code: unknown }).code)
              : "";
          const message =
            code === "voice_disabled"
              ? t("voice.error.disabled")
              : t("voice.error.transcribeFailed", {
                  error: promptError(failure),
                });
          reportVoiceError(message);
        }
      } finally {
        finishingRef.current = false;
        if (mountedRef.current) {
          setPhase("idle");
          setElapsedSec(0);
          setLevels(IDLE_BARS);
        }
      }
    },
    [mapRecorderError, onTranscript, onVoiceError, reportVoiceError, t],
  );

  const cancelRecording = useCallback(() => {
    const recorder = recorderRef.current;
    recorderRef.current = null;
    finishingRef.current = false;
    recorder?.cancel();
    setPhase("idle");
    setElapsedSec(0);
    setLevels(IDLE_BARS);
  }, []);

  useEffect(() => {
    if (phase !== "recording") return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      cancelRecording();
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [phase, cancelRecording]);

  async function startRecording() {
    if (disabled || phaseRef.current !== "idle") return;
    onVoiceError?.(null);

    const reducedMotion = prefersReducedMotion();
    const recorder = createVoiceRecorder({
      maxDurationSec: MAX_RECORDING_SECONDS,
      barCount: DEFAULT_WAVEFORM_BARS,
      onElapsed: (sec) => {
        if (mountedRef.current) setElapsedSec(sec);
      },
      onLevels: (nextLevels) => {
        if (!mountedRef.current) return;
        if (reducedMotion) {
          const avg =
            nextLevels.reduce((acc, v) => acc + v, 0) /
            Math.max(1, nextLevels.length);
          const steady = Number(Math.max(0.18, Math.min(0.85, avg)).toFixed(2));
          setLevels(Array.from({ length: nextLevels.length }, () => steady));
        } else {
          setLevels(nextLevels);
        }
      },
      onMaxDuration: () => {
        void stopAndTranscribe(true);
      },
    });

    recorderRef.current = recorder;
    try {
      await recorder.start();
      if (!mountedRef.current) {
        recorder.cancel();
        return;
      }
      setElapsedSec(0);
      setPhase("recording");
    } catch (failure) {
      recorderRef.current = null;
      if (!mountedRef.current) return;
      setPhase("idle");
      reportVoiceError(mapRecorderError(failure));
    }
  }

  if (!enabled && phase === "idle") {
    return null;
  }

  return (
    <div ref={rootRef} className="voice-input-root">
      {phase === "idle" && (
        <Tooltip content={t("voice.startTooltip")} side="top">
          <button
            type="button"
            className="prompt-voice-btn"
            aria-label={t("voice.startAria")}
            disabled={disabled}
            onMouseDown={captureTextareaSelection}
            onClick={() => {
              if (
                selectionRef.current.start === null &&
                selectionRef.current.end === null
              ) {
                captureTextareaSelection();
              }
              void startRecording();
            }}
          >
            <Mic size={15} aria-hidden="true" />
          </button>
        </Tooltip>
      )}

      {phase === "recording" && (
        <fieldset
          className="voice-recorder-pill"
          aria-label={t("voice.recordingGroupAria")}
        >
          <span className="voice-recording-dot" aria-hidden="true" />
          <div className="voice-waveform" aria-hidden="true">
            {WAVEFORM_SLOTS.map((slotKey, index) => {
              const level = levels[index] ?? 0.14;
              return (
                <span
                  key={slotKey}
                  className="voice-waveform-bar"
                  style={{
                    height: `${Math.round(4 + Math.max(0, Math.min(1, level)) * 12)}px`,
                  }}
                />
              );
            })}
          </div>
          <span
            className="voice-recording-timer"
            title={t("voice.recordingStatus", {
              duration: formatRecordingDuration(elapsedSec),
            })}
          >
            {formatRecordingDuration(elapsedSec)}
          </span>
          <Tooltip content={t("voice.cancelTooltip")} side="top">
            <button
              type="button"
              className="voice-pill-action voice-pill-action--cancel"
              aria-label={t("voice.cancelAria")}
              onClick={cancelRecording}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </Tooltip>
          <Tooltip content={t("voice.finishTooltip")} side="top">
            <button
              type="button"
              className="voice-pill-action voice-pill-action--finish"
              aria-label={t("voice.finishAria")}
              onClick={() => void stopAndTranscribe(false)}
            >
              <Check size={13} aria-hidden="true" />
            </button>
          </Tooltip>
        </fieldset>
      )}

      {phase === "transcribing" && (
        <div
          className="voice-recorder-pill voice-recorder-pill--transcribing"
          role="status"
          aria-busy="true"
          aria-label={t("voice.transcribingAria")}
        >
          <LoaderCircle
            size={13}
            className="voice-transcribing-spinner"
            aria-hidden="true"
          />
          <span className="voice-transcribing-label">
            {t("voice.transcribing")}
          </span>
        </div>
      )}
    </div>
  );
}
