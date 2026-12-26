import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

import { z } from "zod";

import { gradeReply } from "./grading.js";
import { qwen, type CadetProfile } from "./profile.js";
import type { Scenario } from "./scenarios.js";

const exec = promisify(execFile);
const cli = resolve(import.meta.dir, "../../cli/src/index.ts");

export interface World {
  name: string;
  run(scenario: Scenario, profile: CadetProfile): Promise<Evidence>;
}

export async function runTrial(
  { rubric, ...scenario }: Scenario,
  world: World,
  directory: string,
  profile: CadetProfile = qwen,
) {
  let grade: ReturnType<typeof gradeReply> | undefined;
  let evidence: Evidence = { events: [] };
  const metadata = {
    world: world.name,
    scenario,
    profile: { id: profile.id, model: profile.model },
    startedAt: new Date(),
  };
  try {
    evidence = await world.run(scenario, profile);
    if (evidence.error !== undefined) throw new Error(evidence.error);
    if (!evidence.receipt?.accepted || !evidence.events.length)
      throw new Error("Missing trial evidence");
    const reply = verifyHistory(
      evidence.history,
      evidence.conversationId,
      evidence.reply,
    );
    if (rubric) grade = gradeReply(rubric, reply, evidence.events);
    return grade;
  } catch (error) {
    evidence = {
      ...evidence,
      error: error instanceof Error ? error.message : String(error),
    };
    throw error;
  } finally {
    await writeFile(
      join(directory, scenario.id + ".json"),
      JSON.stringify(
        {
          ...metadata,
          ...evidence,
          grade,
          status: evidence.error === undefined ? "completed" : "invalid",
          finishedAt: new Date(),
        },
        null,
        2,
      ) + "\n",
      { mode: 0o600 },
    );
  }
}

const receiptSchema = z.object({
  accepted: z.boolean(),
  messageId: z.string().min(1),
});
export const evidenceSchema = z.object({
  error: z.string().optional(),
  receipt: receiptSchema.optional(),
  events: z.array(z.unknown()),
  conversationId: z.string().optional(),
  history: z.unknown().optional(),
  reply: z.string().optional(),
});
export type Evidence = z.infer<typeof evidenceSchema>;

export async function execute(
  scenario: Scenario,
  profile: CadetProfile,
): Promise<Evidence> {
  const evidence: Evidence = { events: [] };
  try {
    await runCadet(scenario, profile, evidence);
  } catch (error) {
    // Return the partial trace even if the guest cannot finish the trial.
    evidence.error = error instanceof Error ? error.message : String(error);
  }
  return evidence;
}

async function runCadet(
  scenario: Scenario,
  profile: CadetProfile,
  evidence: Evidence,
) {
  await using cleanup = new AsyncDisposableStack();
  const hatchArgs = await profile.setup(cleanup);
  const name = `eval-${crypto.randomUUID()}`;
  const home = await mkdtemp(join(tmpdir(), "cadet-eval-"));
  // A fresh home isolates the CLI's active assistant, credentials and config.
  const options = {
    cwd: home,
    env: { PATH: process.env.PATH, HOME: home },
  };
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
    if (profile.provider === "anthropic") {
      // Supply the key only to setup. Never pass it in Docker args or trial data.
      await exec(process.execPath, [cli, "setup", "--provider", "anthropic"], {
        ...options,
        env: {
          ...options.env,
          ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
        },
        timeout: 120_000,
      });
    } else {
      await inference(
        "providers",
        "create",
        "eval-ollama",
        "--provider",
        "ollama",
        "--base-url",
        "http://127.0.0.1:11434/v1",
      );
    }
    await inference(
      "profiles",
      "create",
      profile.id,
      "--provider",
      profile.provider,
      "--model",
      profile.model,
      "--allow-unlisted",
      ...(profile.provider === "ollama" ? ["--connection", "eval-ollama"] : []),
    );
    await inference("profiles", "active", profile.id);

    const scope = [name, "--conversation-key", scenario.id, "--json"];
    const receipt = receiptSchema.parse(
      JSON.parse(await cadet("message", ...scope, scenario.prompt)),
    );
    evidence.receipt = receipt;
    if (!receipt.accepted) throw new Error("Message was not accepted");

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

const historySchema = z.object({
  id: z.string().min(1),
  messages: z.array(
    z.object({
      role: z.string(),
      content: z
        .array(z.object({ type: z.string(), text: z.string().optional() }))
        .optional(),
    }),
  ),
});

export function verifyHistory(
  history: unknown,
  conversationId: string | undefined,
  reply: string | undefined,
) {
  const result = historySchema.safeParse(history);
  if (!result.success || result.data.id !== conversationId)
    throw new Error("Missing trial conversation");
  const messages = result.data.messages;
  const answer = messages.at(-1);
  const text = answer?.content
    ?.filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("")
    .trim();
  if (
    !messages.some((m) => m.role === "user") ||
    answer?.role !== "assistant" ||
    !text ||
    text !== reply?.trim()
  )
    throw new Error("Conversation history does not match the completed reply");
  return text;
}
