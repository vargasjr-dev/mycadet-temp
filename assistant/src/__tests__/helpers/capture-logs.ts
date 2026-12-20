import { afterEach, beforeEach } from "bun:test";

import { pino } from "pino";

import { setRootLoggerForTests } from "../../util/logger.js";

/** Observe calls before serialization, including calls on child loggers. */
export function captureLogs(
  observe: (level: string, args: unknown[], moduleName: unknown) => void,
) {
  let restore: (() => void) | undefined;
  beforeEach(() => {
    restore = setRootLoggerForTests(
      pino({
        level: "trace",
        hooks: {
          logMethod(args, _method, level) {
            observe(this.levels.labels[level], args, this.bindings().module);
          },
        },
      }),
    );
  });
  afterEach(() => {
    restore?.();
  });
}
