import { afterEach, beforeEach, spyOn } from "bun:test";

const fs = await import("node:fs");

/** Let the CLI read fd 0 through its normal stdin helper. */
export function useStdin(read: () => string | null) {
  let restore: () => void;
  beforeEach(() => {
    const original = fs.readFileSync;
    const reader: {
      readFileSync: (
        path: Parameters<typeof original>[0],
        options?: Parameters<typeof original>[1],
      ) => Buffer | string;
    } = fs;
    const spy = spyOn(reader, "readFileSync").mockImplementation(
      (path, options) => {
        if (path === "/dev/stdin") {
          throw new Error("ENXIO: cannot reopen piped stdin");
        }
        if (path !== 0) {
          return original(path, options);
        }
        const value = read();
        if (value === null) {
          throw new Error("EAGAIN: resource temporarily unavailable");
        }
        return typeof options === "string" || options?.encoding
          ? value
          : Buffer.from(value);
      },
    );
    restore = () => spy.mockRestore();
  });
  afterEach(() => restore());
}
