// Bun validates every workspace before filtering. Supply missing workspace
// metadata from the frozen lock only for the duration of the Docker install.
import { existsSync, unlinkSync } from "node:fs";

const { workspaces } = Bun.JSONC.parse(await Bun.file("bun.lock").text());
const temporary = [];
for (const [path, metadata] of Object.entries(workspaces)) {
  if (!path) continue;
  const file = `${path}/package.json`;
  if (existsSync(file)) continue;
  await Bun.write(file, JSON.stringify(metadata));
  temporary.push(file);
}

const install = Bun.spawnSync(
  ["bun", "install", "--frozen-lockfile", "--ignore-scripts", ...process.argv.slice(2)],
  { stdout: "inherit", stderr: "inherit" },
);
for (const file of temporary) unlinkSync(file);
process.exit(install.exitCode);
