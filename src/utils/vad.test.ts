import test from "node:test";
import assert from "node:assert/strict";
import { computeTimeDomainLevels, createVadTracker } from "./vad";

function makeSamples(amplitude: number, length = 256): Uint8Array {
  const buf = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    const wave = Math.sin((i / length) * Math.PI * 8) * amplitude;
    buf[i] = Math.max(0, Math.min(255, Math.round(128 + wave * 127)));
  }
  return buf;
}

test("computeTimeDomainLevels returns near-zero for silence and higher values for speech", () => {
  const silence = makeSamples(0);
  const speech = makeSamples(0.25);

  const sLvl = computeTimeDomainLevels(silence);
  const vLvl = computeTimeDomainLevels(speech);

  assert.equal(sLvl.rms, 0);
  assert.equal(sLvl.peak, 0);
  assert.ok(vLvl.rms > 0.14);
  assert.ok(vLvl.peak > 0.22);
});

test("VAD auto-stops cleanly after user speaks and then pauses", () => {
  const quiet = makeSamples(0.005);
  const talking = makeSamples(0.18);
  const vad = createVadTracker(0, {
    minRecordMs: 450,
    silenceHoldMs: 580,
    noSpeechTimeoutMs: 5000,
    maxDurationMs: 12000,
  });

  // Initial ambient noise for 200ms
  for (let t = 50; t <= 200; t += 50) {
    const res = vad.update(quiet, t);
    assert.equal(res.shouldStop, false);
    assert.equal(res.speechDetected, false);
  }

  // User speaks from 250ms to 1000ms
  for (let t = 250; t <= 1000; t += 50) {
    const res = vad.update(talking, t);
    assert.equal(res.shouldStop, false);
  }

  // User pauses: should NOT stop at 1400ms (400ms pause), SHOULD stop by 1600ms (600ms pause)
  const midPause = vad.update(quiet, 1400);
  assert.equal(midPause.speechDetected, true);
  assert.equal(midPause.shouldStop, false);

  const endPause = vad.update(quiet, 1600);
  assert.equal(endPause.speechDetected, true);
  assert.equal(endPause.shouldStop, true);
  assert.equal(endPause.reason, "silence_after_speech");
});

test("VAD stops on no_speech_timeout if user never speaks", () => {
  const quiet = makeSamples(0.004);
  const vad = createVadTracker(1000, { noSpeechTimeoutMs: 5000 });

  assert.equal(vad.update(quiet, 3000).shouldStop, false);
  const timedOut = vad.update(quiet, 6050);
  assert.equal(timedOut.shouldStop, true);
  assert.equal(timedOut.reason, "no_speech_timeout");
  assert.equal(timedOut.speechDetected, false);
});
