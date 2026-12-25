import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

const exec = promisify(execFile);
const cli = resolve(import.meta.dir, "../../cli/src/index.ts");

// On Linux the default bridge can be down until Docker starts a container,
// so it may be absent from os.networkInterfaces().
export function ollamaHost() {
  if (process.platform === "linux" && Bun.which("ip")) {
    const { stdout } = Bun.spawnSync(["ip", "-4", "addr", "show", "docker0"]);
    const address = /inet ([\d.]+)\//.exec(stdout.toString())?.[1];
    if (address) return address;
  }
  return "host.docker.internal";
}

export async function runTrial(scenario: { id: string; prompt: string }) {
  const name = `eval-${crypto.randomUUID()}`;
  const home = await mkdtemp(join(tmpdir(), "cadet-eval-"));
  // A fresh home isolates the CLI's active assistant, credentials and config.
  const options = { cwd: home, env: { PATH: process.env.PATH, HOME: home } };
  async function cadet(...args: string[]) {
    const { stdout } = await exec(process.execPath, [cli, ...args], {
      ...options,
      timeout: args[0] === "hatch" ? 900_000 : 120_000,
    });
    return stdout;
  }
  const inference = (...args: string[]) =>
    cadet("exec", name, "--", "assistant", "inference", ...args);

  let hatched = false;
  try {
    await cadet("hatch", "--remote", "docker", "--name", name);
    hatched = true;
    await inference(
      "providers",
      "create",
      "eval-ollama",
      "--provider",
      "ollama",
      "--base-url",
      `http://${ollamaHost()}:11434/v1`,
    );
    await inference(
      "profiles",
      "create",
      "eval-qwen",
      "--provider",
      "ollama",
      "--model",
      "qwen3.5:4b",
      "--allow-unlisted",
      "--connection",
      "eval-ollama",
    );
    await inference("profiles", "active", "eval-qwen");

    const scope = [name, "--conversation-key", scenario.id, "--json"];
    const receipt = JSON.parse(
      await cadet("message", ...scope, scenario.prompt),
    );
    if (!receipt.accepted || !receipt.messageId)
      throw new Error("Message was not accepted");

    // This is a fresh conversation. Replay covers even a reply that finished
    // before the message command returned. Never infer completion from silence.
    const events = spawn(
      process.execPath,
      [cli, "events", ...scope, "--last-seen-seq", "0"],
      {
        ...options,
        stdio: ["ignore", "pipe", "inherit"],
        timeout: 180_000,
      },
    );
    try {
      return await readReply(
        createInterface({ input: events.stdout }),
        receipt.messageId,
      );
    } finally {
      events.kill();
    }
  } finally {
    if (hatched) {
      try {
        await cadet("retire", name, "--yes");
      } catch (error) {
        console.error(`Could not retire ${name}. Trial home retained at ${home}`);
        throw error;
      }
    }
    await rm(home, { recursive: true, force: true });
  }
}

export async function readReply(
  lines: AsyncIterable<string>,
  messageId: string,
) {
  let started = false;
  const replies = new Map<string, string>();
  for await (const line of lines) {
    const { message } = JSON.parse(line);
    if (message.type === "user_message_echo" && message.messageId === messageId)
      started = true;
    if (!started) continue;
    if (message.type === "error") throw new Error(message.message);
    if (message.type === "assistant_text_delta") {
      replies.set(
        message.messageId,
        (replies.get(message.messageId) ?? "") + message.text,
      );
    }
    if (message.type === "message_complete" && message.source !== "aux") {
      const reply = replies.get(message.messageId);
      if (!reply?.trim())
        throw new Error("Cadet completed without a text reply");
      return reply;
    }
  }
  throw new Error("Event stream ended before the reply completed");
}
