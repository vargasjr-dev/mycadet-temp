// Child process for the buffer-file cross-process test: appends `count`
// uniquely tagged entries to `bufferPath`. Windows uses the production
// writer so the child participates in the cross-process lock.
//
// usage: bun buffer-appender.ts <bufferPath> <count> <tag>

import { appendFileSync } from "node:fs";
import { dirname } from "node:path";

import { appendBufferAndArchive } from "../../buffer-file.js";

const [bufferPath, countArg, tag] = process.argv.slice(2);
if (!bufferPath || !countArg || !tag) {
  throw new Error("usage: buffer-appender <bufferPath> <count> <tag>");
}
const count = Number.parseInt(countArg, 10);
const rootDir = dirname(bufferPath);
const now = new Date();
for (let i = 0; i < count; i++) {
  const entry = `- [Apr 27, 9:00 AM] ${tag}-${i}\n`;
  if (process.platform === "win32") {
    appendBufferAndArchive({ rootDir, entry, now });
  } else {
    appendFileSync(bufferPath, entry, "utf-8");
  }
}
