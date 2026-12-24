import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { getWorkspaceDir } from "../../util/layout.js";
export function seedConceptPage(slug: string, body: string) {
  const file = join(getWorkspaceDir(), "memory", "concepts", slug + ".md");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
}
