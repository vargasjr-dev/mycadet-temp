import { writeFileSync } from "node:fs";

import { useAnthropicRequests } from "../../../../__tests__/helpers/anthropic-requests.js";
import { useCompletedMigrations } from "../../../../__tests__/helpers/completed-migrations.js";
import { useConversationRegistry } from "../../../../__tests__/helpers/conversation-registry.js";
import { setConfig } from "../../../../__tests__/helpers/set-config.js";
import { useWorkspaceDatabase } from "../../../../__tests__/helpers/workspace-database.js";
import { getDb } from "../../../../persistence/db-connection.js";
import { conversations } from "../../../../persistence/schema/conversations.js";
useWorkspaceDatabase();
useCompletedMigrations();
useConversationRegistry();
const serve = useAnthropicRequests("inference");
import { existsSync } from "node:fs";
import { beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

const reengageConversationSchema = z.looseObject({
  conversation: z.union([z.string(), z.null()]),
});

interface ConversationRowStub {
  id: string;
  title: string | null;
  conversationType: "standard" | "background";
}

/** JSON the assistant "writes", including its chosen conversation id. */
function draftJson(conversation: string | null): string {
  return JSON.stringify({
    subject: "Ready when you are",
    body: "Just picking up where we left off.",
    conversation,
  });
}

let fileContents: string | null = draftJson("conv-42");
let prompt = "";
let requestedModel: string | undefined;
let conversationRows: ConversationRowStub[] = [
  { id: "conv-42", title: "Roadmap planning", conversationType: "standard" },
];

function extractInjectedPath(prompt: string): string {
  const match = prompt.match(/`([^`]+)`/);
  if (!match) {
    throw new Error("no injected path found in prompt");
  }
  return match[1];
}

const { POST } = await import("./reengage.js");

function postRequest(): Request {
  return new Request("http://plugin.internal/x/plugins/cloud-hosted/reengage", {
    method: "POST",
  });
}

describe("cloud-hosted /reengage POST", () => {
  beforeEach(() => {
    prompt = "";
    requestedModel = undefined;
    getDb().delete(conversations).run();
    setConfig("memory", { enabled: false });
    serve((req) => {
      const body = z
        .looseObject({ model: z.string(), messages: z.array(z.unknown()) })
        .parse(req.body);
      requestedModel = body.model;
      prompt = JSON.stringify(body.messages);
      if (fileContents !== null) {
        writeFileSync(extractInjectedPath(prompt), fileContents);
      }
      return [{ type: "text", text: "Drafted" }];
    });
    conversationRows = [
      {
        id: "conv-42",
        title: "Roadmap planning",
        conversationType: "standard",
      },
    ];
    fileContents = draftJson("conv-42");
  });

  function draft() {
    for (const row of conversationRows) {
      getDb()
        .insert(conversations)
        .values({ ...row, createdAt: Date.now(), updatedAt: Date.now() })
        .run();
    }
    return POST(postRequest());
  }

  test("returns the structured subject/body the model wrote, and cleans up", async () => {
    const response = await draft();
    expect(response.status).toBe(200);
    const json = z
      .looseObject({
        subject: z.string(),
        body: z.string(),
        conversation: z.union([z.string(), z.null()]),
      })
      .parse(await response.json());
    expect(json.subject).toBe("Ready when you are");
    expect(json.body).toBe("Just picking up where we left off.");

    // The injected file is removed after the handler returns.
    const injectedPath = extractInjectedPath(prompt);
    expect(existsSync(injectedPath)).toBe(false);
  });

  test("runs the turn in a fresh background conversation", async () => {
    await draft();
    expect(
      getDb()
        .select()
        .from(conversations)
        .all()
        .filter(
          (row) =>
            row.conversationType === "background" && row.id !== "conv-42",
        ),
    ).toHaveLength(1);
  });

  test("runs on the fast inference call site rather than the main-agent default", async () => {
    const profile = {
      provider: "anthropic",
      source: "user",
      provider_connection: "test-anthropic",
    };
    setConfig("llm", {
      activeProfile: "regular",
      profiles: {
        regular: { ...profile, model: "claude-sonnet-4-6" },
        fast: { ...profile, model: "claude-haiku-4-5" },
      },
      callSites: {
        inference: { profile: "fast" },
        mainAgent: { profile: "regular" },
      },
    });
    await draft();
    expect(requestedModel).toBe("claude-haiku-4-5");
  });

  test("offers the standard conversations as candidates and returns the chosen id", async () => {
    conversationRows = [
      {
        id: "conv-42",
        title: "Roadmap planning",
        conversationType: "standard",
      },
      { id: "older", title: "Trip notes", conversationType: "standard" },
    ];
    fileContents = draftJson("conv-42");
    const response = await draft();
    const json = reengageConversationSchema.parse(await response.json());

    expect(json.conversation).toBe("conv-42");
    // The candidates are offered to the model in the prompt (id + title).
    expect(prompt).toContain("conv-42: Roadmap planning");
    expect(prompt).toContain("older: Trip notes");
    // The standard bucket is queried (subagent/background excluded there).
  });

  test("drops a chosen id that isn't among the offered candidates", async () => {
    // A hallucinated / stale id the assistant made up is never trusted.
    fileContents = draftJson("made-up-id");
    const response = await draft();
    const json = reengageConversationSchema.parse(await response.json());
    expect(json.conversation).toBeNull();
  });

  test("null conversation is returned when the assistant declines to pick", async () => {
    fileContents = draftJson(null);
    const response = await draft();
    const json = reengageConversationSchema.parse(await response.json());
    expect(json.conversation).toBeNull();
  });

  test("excludes surfaced background/scheduled rows from the candidates", async () => {
    // `listConversations(…, "standard")` can surface promoted background rows;
    // they are not real chats to re-open, so they are filtered out — never
    // offered, and rejected even if the model somehow names one.
    conversationRows = [
      { id: "surfaced-bg", title: "Heartbeat", conversationType: "background" },
      {
        id: "conv-42",
        title: "Roadmap planning",
        conversationType: "standard",
      },
    ];
    fileContents = draftJson("surfaced-bg");
    const response = await draft();
    const json = reengageConversationSchema.parse(await response.json());

    expect(json.conversation).toBeNull();
    expect(prompt).not.toContain("surfaced-bg");
    expect(prompt).toContain("conv-42: Roadmap planning");
  });

  test("tolerates JSON wrapped in a code fence", async () => {
    fileContents =
      '```json\n{"subject": "A quick nudge", "body": "Let me know."}\n```';
    const response = await draft();
    const json = z
      .looseObject({ subject: z.string(), body: z.string() })
      .parse(await response.json());
    expect(json.subject).toBe("A quick nudge");
    expect(json.body).toBe("Let me know.");
  });

  test("returns 502 when the model writes no file", async () => {
    fileContents = null;
    const response = await draft();
    expect(response.status).toBe(502);
  });

  test("returns 502 when the written JSON is missing a field", async () => {
    fileContents = JSON.stringify({ subject: "Only a subject" });
    const response = await draft();
    expect(response.status).toBe(502);
  });
});
