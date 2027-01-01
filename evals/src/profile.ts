import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { diagnostic, trialCleanup, progress } from "./progress.js";

const exec = promisify(execFile);

export interface CadetProfile {
  id: string;
  model: string;
  provider: "ollama" | "anthropic";
  setup(): Promise<string[]>;
}

export const qwen: CadetProfile = {
  id: "ollama-qwen",
  model: "qwen3.5:4b",
  provider: "ollama",
  async setup() {
    progress("Starting Ollama");
    const docker = async (...args: string[]) =>
      (await exec("docker", args, { timeout: 1_800_000 })).stdout.trim();

    // Cadet shares Ollama's loopback. Only the Cadet gateway gets a host port.
    const container = await docker(
      "run",
      "-d",
      "--rm",
      "-p",
      "127.0.0.1::7830",
      "-e",
      "OLLAMA_HOST=127.0.0.1:11434",
      "-e",
      "OLLAMA_CONTEXT_LENGTH=32768",
      "-v",
      "cadet-evals-models:/root/.ollama/models",
      "ollama/ollama",
    );
    trialCleanup().defer(async () => {
      await docker("rm", "-f", container);
    });
    const port = (await docker("port", container, "7830/tcp"))
      .split(":")
      .at(-1)!;

    const ollama = ["exec", container, "ollama"];
    for (let attempt = 1; ; attempt++) {
      try {
        await docker(...ollama, "list");
        break;
      } catch (error) {
        if (attempt === 30) throw error;
        await Bun.sleep(1000);
      }
    }
    try {
      await docker(...ollama, "show", this.model);
    } catch {
      progress(`Downloading ${this.model}`);
      const pull = Bun.spawn(["docker", ...ollama, "pull", this.model], {
        stdout: "ignore",
        stderr: "pipe",
        timeout: 1_800_000,
      });
      let tail = "";
      const decoder = new TextDecoder();
      for await (const chunk of pull.stderr) {
        process.stderr.write(chunk);
        tail = (tail + decoder.decode(chunk, { stream: true })).slice(-4096);
      }
      if ((await pull.exited) !== 0)
        throw new Error(`Failed to pull ${this.model}\n${diagnostic(tail)}`);
    }

    return [
      "--remote",
      "docker",
      "--netns-container",
      container,
      "--gateway-port",
      port,
    ];
  },
};

export const opus: CadetProfile = {
  id: "opus-5.6",
  model: "claude-opus-5-6",
  provider: "anthropic",
  async setup() {
    return ["--remote", "docker"];
  },
};

export const profiles = [qwen, opus];
