import { readFileSync } from "node:fs";
import path from "node:path";

type CliRuntimeManifest = {
  version: string;
  bunVersion: string;
  runtimeBuildId?: string;
  releaseChannel?: string;
};

export const CLI_RUNTIME_ENTRIES = [
  "bun.exe",
  "cadet.cmd",
  "assistant.cmd",
  "cli",
  "assistant",
  "gateway",
  "credential-executor",
  "packages",
  "scripts",
  "templates",
  "bundled-skills",
  "brain-graph",
  "default-plugins",
  "first-party-skills",
  "web-dist",
  "node_modules",
  "web-tree-sitter.wasm",
  "tree-sitter-bash.wasm",
] as const;

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

export function readRuntimeManifest(
  runtimeDir: string,
): CliRuntimeManifest | undefined {
  return readJson<CliRuntimeManifest>(path.join(runtimeDir, "runtime.json"));
}
