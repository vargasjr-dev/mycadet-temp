import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

for (const replaced of [false, true]) {
  test(`PID task ${replaced ? "preserves a successor's PID" : "removes its own PID"} on exit`, () => {
    const workspace = mkdtempSync(join(tmpdir(), "cadet-pid-"));
    const path = join(workspace, "cadet.pid");
    try {
      const child = Bun.spawnSync({
        cmd: [
          process.execPath,
          "-e",
          `
          import { startPidFile } from "./daemon-control.ts";
          import { readFileSync, writeFileSync } from "node:fs";
          const path = process.argv[1];
          startPidFile();
          if (readFileSync(path, "utf8") !== String(process.pid)) process.exit(2);
          if (process.argv[2]) writeFileSync(path, process.argv[2]);
          process.exit(0);
        `,
          path,
          replaced ? String(process.pid) : "",
        ],
        cwd: import.meta.dir,
        env: { ...process.env, CADET_WORKSPACE_DIR: workspace },
      });
      expect(child.exitCode, child.stderr.toString()).toBe(0);
      if (replaced) {
        expect(readFileSync(path, "utf8")).toBe(String(process.pid));
      } else {
        expect(existsSync(path)).toBe(false);
      }
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
}
