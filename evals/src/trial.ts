import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

import type { CadetProfile } from "./profile.js";
import type { Scenario } from "./scenarios.js";

const exec = promisify(execFile);
const cli = resolve(import.meta.dir, "../../cli/src/index.ts");

export async function runTrial(
  scenario: Scenario,
  profile: CadetProfile,
  directory: string,
) {
  const evidence = {
    scenario,
    profile: { id: profile.id, model: profile.model },
    startedAt: new Date(),
    events: [] as unknown[],
  };
  let failure: string | undefined;
  try {
    await execute(scenario, profile, evidence);
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    await writeFile(
      join(directory, scenario.id + ".json"),
      JSON.stringify(
        {
          ...evidence,
          status: failure === undefined ? "completed" : "invalid",
          error: failure,
          finishedAt: new Date(),
        },
        null,
        2,
      ) + "\n",
      { mode: 0o600 },
    );
  }
}

interface Evidence {
  receipt?: { accepted: boolean; messageId: string };
  events: unknown[];
  conversationId?: string;
  history?: unknown;
  reply?: string;
}

async function execute(
  scenario: Scenario,
  profile: CadetProfile,
  evidence: Evidence,
) {
  await using cleanup = new AsyncDisposableStack();
  const { hatchArgs, configure } = await profile.setup(cleanup);
  const name = `eval-${crypto.randomUUID()}`;
  const home = await mkdtemp(join(tmpdir(), "cadet-eval-"));
  // A fresh home isolates the CLI's active assistant, credentials and config.
  const options = { cwd: home, env: { PATH: process.env.PATH, HOME: home } };
  async function cadet(...args: string[]) {
    const { stdout } = await exec(process.execPath, [cli, ...args], {
      ...options,
      maxBuffer: 16 * 1024 * 1024,
      timeout: args[0] === "hatch" ? 900_000 : 120_000,
    });
    return stdout;
  }
  const inference = (...args: string[]) =>
    cadet("exec", name, "--", "assistant", "inference", ...args);

  let hatched = false;
  try {
    await cadet("hatch", ...hatchArgs, "--name", name);
    hatched = true;
    await configure(inference);

    const scope = [name, "--conversation-key", scenario.id, "--json"];
    const receipt = JSON.parse(
      await cadet("message", ...scope, scenario.prompt),
    );
    evidence.receipt = receipt;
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
        timeout: 600_000,
      },
    );
    try {
      evidence.reply = await readReply(
        createInterface({ input: events.stdout }),
        receipt.messageId,
        evidence,
      );
    } finally {
      events.kill();
      if (evidence.conversationId) {
        evidence.history = JSON.parse(
          await cadet(
            "exec",
            name,
            "--",
            "assistant",
            "conversations",
            "export",
            evidence.conversationId,
            "--format",
            "json",
          ),
        );
      }
    }
    verifyHistory(evidence.history, evidence.conversationId, evidence.reply);
  } finally {
    if (hatched) {
      try {
        await cadet("retire", name, "--yes");
      } catch (error) {
        console.error(
          `Could not retire ${name}. Trial home retained at ${home}`,
        );
        throw error;
      }
    }
    await rm(home, { recursive: true, force: true });
  }
}

export async function readReply(
  lines: AsyncIterable<string>,
  messageId: string,
  evidence: Evidence,
) {
  const replies = new Map<string, string>();
  for await (const line of lines) {
    const event = JSON.parse(line);
    const { message } = event;
    const conversationId = event.conversationId ?? message.conversationId;
    if (
      !evidence.conversationId &&
      message.type === "user_message_echo" &&
      message.messageId === messageId
    )
      evidence.conversationId = conversationId;
    if (!evidence.conversationId || conversationId !== evidence.conversationId)
      continue;
    evidence.events.push(event);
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

export function verifyHistory(
  history: unknown,
  conversationId: string | undefined,
  reply: string,
) {
  if (
    !conversationId ||
    !history ||
    typeof history !== "object" ||
    !("id" in history) ||
    history.id !== conversationId ||
    !("messages" in history) ||
    !Array.isArray(history.messages)
  )
    throw new Error("Missing trial conversation");
  const messages = history.messages;
  const answer = messages.at(-1);
  if (
    !messages.some((m) => m.role === "user") ||
    answer?.role !== "assistant" ||
    !Array.isArray(answer.content) ||
    answer.content
      .filter((block: { type: string }) => block.type === "text")
      .map((block: { text: string }) => block.text)
      .join("")
      .trim() !== reply.trim()
  )
    throw new Error("Conversation history does not match the completed reply");
}
