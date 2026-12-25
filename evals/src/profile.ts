import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export interface CadetProfile {
  id: string;
  model: string;
  setup(cleanup: AsyncDisposableStack): Promise<{
    hatchArgs: string[];
    configure(inference: (...args: string[]) => Promise<string>): Promise<void>;
  }>;
}

export const qwen: CadetProfile = {
  id: "ollama-qwen",
  model: "qwen3.5:4b",
  async setup(cleanup) {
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

    return {
      hatchArgs: [
        "--remote",
        "docker",
        "--netns-container",
        container,
        "--gateway-port",
        port,
      ],
      configure: async (inference) => {
        await inference(
          "providers",
          "create",
          "eval-ollama",
          "--provider",
          "ollama",
          "--base-url",
          "http://127.0.0.1:11434/v1",
        );
        await inference(
          "profiles",
          "create",
          this.id,
          "--provider",
          "ollama",
          "--model",
          this.model,
          "--allow-unlisted",
          "--connection",
          "eval-ollama",
        );
        await inference("profiles", "active", this.id);
      },
    };
  },
};
