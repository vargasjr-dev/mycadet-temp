/** A fixed-size, time-paced ring buffer of amplitude samples. */
export interface AmplitudeHistory {
  readonly size: number;
  push(amp: number, dtMs: number): void;
  /**
   * Read oldest-first into `out`, applying a centred moving average of width
   * `smooth` samples (1 = raw). `out` must be at least {@link size} long.
   */
  read(out: Float32Array, smooth?: number): void;
}

export function createAmplitudeHistory({
  size,
  periodMs,
}: {
  size: number;
  periodMs: number;
}): AmplitudeHistory {
  const samples = new Float32Array(size);
  // Index of the oldest sample, i.e. the left edge of the rendered terrain.
  let head = 0;
  let elapsed = 0;

  return {
    size,

    push(amp: number, dtMs: number): void {
      elapsed += Math.max(0, dtMs);
      let pushes = Math.floor(elapsed / periodMs);
      if (pushes <= 0) {
        return;
      }
      elapsed -= pushes * periodMs;
      pushes = Math.min(pushes, size);
      for (let i = 0; i < pushes; i++) {
        samples[head] = amp;
        head = (head + 1) % size;
      }
    },

    read(out: Float32Array, smooth = 1): void {
      const half = Math.max(0, Math.floor(smooth / 2));
      for (let i = 0; i < size; i++) {
        if (half === 0) {
          out[i] = samples[(head + i) % size];
          continue;
        }
        let sum = 0;
        let count = 0;
        for (let k = -half; k <= half; k++) {
          const j = i + k;
          if (j < 0 || j >= size) {
            continue;
          }
          sum += samples[(head + j) % size];
          count++;
        }
        out[i] = count > 0 ? sum / count : 0;
      }
    },
  };
}
