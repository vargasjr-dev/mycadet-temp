import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export interface CadetProfile {
  id: string;
  model: string;
  setup(
    cleanup: AsyncDisposableStack,
    remote: "docker" | "local",
  ): Promise<string[]>;
}

export const qwen: CadetProfile = {
  id: "ollama-qwen",
  model: "qwen3.5:4b",
  async setup(cleanup, remote) {
    if (remote === "local") {
      // The guest image already contains the model. Never start a native
      // daemon on the host running evals.
      const server = Bun.spawn(["ollama", "serve"], {
        stdout: "ignore",
        stderr: "inherit",
        env: { ...process.env, OLLAMA_HOST: "127.0.0.1:11434" },
      });
      cleanup.defer(async () => {
        server.kill();
        await server.exited;
      });
      for (let attempt = 1; ; attempt++) {
        try {
          await exec("ollama", ["show", this.model]);
          return ["--remote", "local"];
        } catch (error) {
          if (server.exitCode !== null || attempt === 30) throw error;
          await Bun.sleep(1000);
        }
      }
    }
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
      "-v",
      "cadet-evals-models:/root/.ollama/models",
      "ollama/ollama",
    );
    cleanup.defer(async () => {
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
      // Stream the initial multi-GB download's progress directly to the terminal.
      const pull = Bun.spawn(["docker", ...ollama, "pull", this.model], {
        stdout: "inherit",
        stderr: "inherit",
        timeout: 1_800_000,
      });
      if ((await pull.exited) !== 0)
        throw new Error(`Failed to pull ${this.model}`);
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
