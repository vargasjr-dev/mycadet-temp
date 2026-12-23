import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach } from "bun:test";

export function usePersonaFile(filename: "guardian.md" | "default.md") {
  const directory = join(process.env.CADET_WORKSPACE_DIR!, "users");
  const path = join(directory, filename);
  const clear = () => rmSync(path, { force: true });
  afterEach(clear);
  return (content: string | null) => {
    if (content === null) {
      clear();
      return;
    }
    mkdirSync(directory, { recursive: true });
    writeFileSync(path, content);
  };
}
