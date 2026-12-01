export interface VadDecision {
  rms: number;
  peak: number;
  speechDetected: boolean;
  shouldStop: boolean;
  reason: "silence_after_speech" | "no_speech_timeout" | "max_duration" | null;
}

export interface VadOptions {
  /** Minimum elapsed recording time before auto-stopping after speech (ms). */
  minRecordMs?: number;
  /** Trailing silence duration after speech ends before auto-sending (ms). */
  silenceHoldMs?: number;
  /** Stop early if user taps mic and says nothing for this long (ms). */
  noSpeechTimeoutMs?: number;
  /** Maximum recording length (ms). */
  maxDurationMs?: number;
}

export function computeTimeDomainLevels(samples: Uint8Array): {
  rms: number;
  peak: number;
} {
  if (samples.length === 0) {
    return { rms: 0, peak: 0 };
  }
  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const centered = (samples[i] - 128) / 128;
    const abs = Math.abs(centered);
    if (abs > peak) peak = abs;
    sumSq += centered * centered;
  }
  return {
    rms: Math.sqrt(sumSq / samples.length),
    peak,
  };
}

export function createVadTracker(startedAtMs: number, opts: VadOptions = {}) {
  const minRecordMs = opts.minRecordMs ?? 450;
  const silenceHoldMs = opts.silenceHoldMs ?? 580;
  const noSpeechTimeoutMs = opts.noSpeechTimeoutMs ?? 5000;
  const maxDurationMs = opts.maxDurationMs ?? 12000;

  let noiseFloor = 0.006;
  let calibratedSamples = 0;
  let consecutiveActiveTicks = 0;
  let speechDetected = false;
  let lastSpeechAt = startedAtMs;

  return {
    update(samples: Uint8Array, nowMs: number): VadDecision {
      const elapsed = nowMs - startedAtMs;
      const { rms, peak } = computeTimeDomainLevels(samples);

      // Calibrate adaptive ambient noise floor from early quiet frames
      if (!speechDetected && calibratedSamples < 8) {
        if (calibratedSamples === 0) {
          noiseFloor = Math.min(0.04, Math.max(0.003, rms));
        } else {
          noiseFloor = Math.min(0.04, noiseFloor * 0.75 + rms * 0.25);
        }
        calibratedSamples += 1;
      }

      const startThreshold = Math.max(0.015, noiseFloor * 2.2);
      const continueThreshold = Math.max(0.01, noiseFloor * 1.55);

      const isActive =
        rms >= (speechDetected ? continueThreshold : startThreshold) ||
        peak >= Math.max(0.042, noiseFloor * 4.5);

      if (isActive) {
        consecutiveActiveTicks += 1;
        if (speechDetected || consecutiveActiveTicks >= 2) {
          speechDetected = true;
          lastSpeechAt = nowMs;
        }
      } else {
        consecutiveActiveTicks = 0;
      }

      if (elapsed >= maxDurationMs) {
        return {
          rms,
          peak,
          speechDetected,
          shouldStop: true,
          reason: "max_duration",
        };
      }

      if (!speechDetected && elapsed >= noSpeechTimeoutMs) {
        return {
          rms,
          peak,
          speechDetected,
          shouldStop: true,
          reason: "no_speech_timeout",
        };
      }

      if (
        speechDetected &&
        elapsed >= minRecordMs &&
        nowMs - lastSpeechAt >= silenceHoldMs
      ) {
        return {
          rms,
          peak,
          speechDetected,
          shouldStop: true,
          reason: "silence_after_speech",
        };
      }

      return {
        rms,
        peak,
        speechDetected,
        shouldStop: false,
        reason: null,
      };
    },
  };
}
