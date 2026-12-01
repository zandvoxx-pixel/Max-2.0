export function downsampleFloat32ToInt16(
  input: Float32Array,
  inputSampleRate: number,
  targetSampleRate = 16000
): Int16Array {
  if (input.length === 0) {
    return new Int16Array(0);
  }

  if (
    !Number.isFinite(inputSampleRate) ||
    inputSampleRate <= 0 ||
    inputSampleRate === targetSampleRate
  ) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const clamped = Math.max(-1, Math.min(1, input[i]));
      out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    }
    return out;
  }

  const ratio = inputSampleRate / targetSampleRate;
  const outputLength = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outputLength);

  if (ratio > 1) {
    for (let i = 0; i < outputLength; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(input.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = start; j < end; j++) {
        sum += input[j];
      }
      const avg = sum / (end - start);
      const clamped = Math.max(-1, Math.min(1, avg));
      out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    }
    return out;
  }

  for (let i = 0; i < outputLength; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = input[idx] ?? 0;
    const s1 = input[Math.min(input.length - 1, idx + 1)] ?? s0;
    const interp = s0 + (s1 - s0) * frac;
    const clamped = Math.max(-1, Math.min(1, interp));
    out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
  }
  return out;
}

export function int16ToBase64(samples: Int16Array): string {
  const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  let binary = "";
  const chunkSize = 8192;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + chunkSize));
    let part = "";
    for (let j = 0; j < slice.length; j++) {
      part += String.fromCharCode(slice[j]);
    }
    binary += part;
  }
  return btoa(binary);
}

export function base64ToPcmFloat32(
  base64: string,
  pendingByte: number | null = null
): { samples: Float32Array; nextPendingByte: number | null } {
  const binary = atob(base64);
  const totalBytes = binary.length + (pendingByte !== null ? 1 : 0);
  if (totalBytes < 2) {
    const nextByte =
      totalBytes === 1
        ? pendingByte !== null
          ? pendingByte
          : binary.charCodeAt(0)
        : null;
    return { samples: new Float32Array(0), nextPendingByte: nextByte };
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  if (pendingByte !== null) {
    bytes[0] = pendingByte;
    offset = 1;
  }
  for (let i = 0; i < binary.length; i++) {
    bytes[offset + i] = binary.charCodeAt(i);
  }

  const evenLen = totalBytes - (totalBytes % 2);
  const nextPendingByte = totalBytes % 2 === 1 ? bytes[totalBytes - 1] : null;
  const sampleCount = evenLen / 2;
  const samples = new Float32Array(sampleCount);
  const view = new DataView(bytes.buffer, bytes.byteOffset, evenLen);
  for (let i = 0; i < sampleCount; i++) {
    samples[i] = view.getInt16(i * 2, true) / 32768;
  }

  return { samples, nextPendingByte };
}

export function computePcmRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    sumSq += samples[i] * samples[i];
  }
  return Math.sqrt(sumSq / samples.length);
}
