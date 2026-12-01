import assert from "node:assert/strict";
import test from "node:test";
import {
  base64ToPcmFloat32,
  computePcmRms,
  downsampleFloat32ToInt16,
  int16ToBase64,
} from "./audioPcm";

test("downsampleFloat32ToInt16 downsamples 48kHz to 16kHz at 3:1 ratio", () => {
  const input = new Float32Array(480);
  for (let i = 0; i < input.length; i++) {
    input[i] = Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.5;
  }
  const out = downsampleFloat32ToInt16(input, 48000, 16000);
  assert.equal(out.length, 160);
  const peak = out.reduce((acc, v) => Math.max(acc, Math.abs(v)), 0);
  assert.ok(peak > 12000 && peak < 17000, `Unexpected peak ${peak}`);
});

test("int16ToBase64 and base64ToPcmFloat32 roundtrip cleanly even across odd byte splits", () => {
  const original = new Int16Array([0, 16384, -16384, 32767, -32768]);
  const b64 = int16ToBase64(original);
  const { samples, nextPendingByte } = base64ToPcmFloat32(b64, null);
  assert.equal(nextPendingByte, null);
  assert.equal(samples.length, original.length);
  assert.ok(Math.abs(samples[1] - 0.5) < 0.001);
  assert.ok(Math.abs(samples[2] + 0.5) < 0.001);
  assert.ok(Math.abs(samples[4] + 1.0) < 0.001);

  // Split raw bytes at an odd boundary (5 bytes + 5 bytes)
  const raw = atob(b64);
  const part1 = btoa(raw.slice(0, 5));
  const part2 = btoa(raw.slice(5));
  const first = base64ToPcmFloat32(part1, null);
  assert.equal(first.samples.length, 2);
  assert.notEqual(first.nextPendingByte, null);
  const second = base64ToPcmFloat32(part2, first.nextPendingByte);
  assert.equal(second.samples.length, 3);
  assert.equal(second.nextPendingByte, null);
});

test("computePcmRms reports 0 for silence and positive RMS for tone", () => {
  assert.equal(computePcmRms(new Float32Array(128)), 0);
  const tone = new Float32Array(128).fill(0.25);
  assert.ok(Math.abs(computePcmRms(tone) - 0.25) < 1e-6);
});
