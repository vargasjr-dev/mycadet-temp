import { afterEach, beforeEach } from "bun:test";

/** Client deadlines are local timers and aren't serialized on the IPC wire. */
export function captureTimeoutDelays(
  onTimeout?: (delay: number, fire: () => void) => void,
) {
  const delays: number[] = [];
  let original: typeof setTimeout;
  beforeEach(() => {
    delays.length = 0;
    original = globalThis.setTimeout;
    globalThis.setTimeout = new Proxy(original, {
      apply(target, receiver, args: Parameters<typeof setTimeout>) {
        delays.push(args[1] ?? 0);
        const [callback, delay, ...rest] = args;
        if (typeof callback === "function") {
          onTimeout?.(delay ?? 0, () => callback(...rest));
        }
        return Reflect.apply(target, receiver, args);
      },
    });
  });
  afterEach(() => {
    globalThis.setTimeout = original;
  });
  return delays;
}
