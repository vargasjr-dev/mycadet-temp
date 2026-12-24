import { beforeAll, describe, expect, test } from "bun:test";

import { useWorkspaceDatabase } from "../__tests__/helpers/workspace-database.js";
import {
  createConversation,
  type MessageRole,
} from "../persistence/conversation-crud.js";
import { getDb } from "../persistence/db-connection.js";
import { messages } from "../persistence/schema/conversations.js";
import type { ContentBlock } from "../providers/types.js";

type TestMessage = {
  id: string;
  conversationId: string;
  role: MessageRole;
  content: ContentBlock[];
  createdAt: number;
  metadata: string | null;
  clientMessageId: string | null;
  finalized: number;
};

const parentMessages: TestMessage[] = [
  {
    id: "msg-parent-1",
    conversationId: "parent-conv",
    role: "user",
    content: [{ type: "text", text: "go research foo" }],
    createdAt: 1_700_000_000_000,
    metadata: null,
    clientMessageId: null,
    finalized: 1,
  },
  {
    id: "msg-parent-2",
    conversationId: "parent-conv",
    role: "assistant",
    content: [{ type: "text", text: "spawning subagent" }],
    createdAt: 1_700_000_001_000,
    metadata: JSON.stringify({
      subagentNotification: {
        subagentId: "sa-1",
        label: "research-foo",
        status: "completed",
        conversationId: "child-conv-1",
      },
    }),
    clientMessageId: null,
    finalized: 1,
  },
];

const childMessages: TestMessage[] = [
  {
    id: "msg-child-1",
    conversationId: "child-conv-1",
    role: "user",
    content: [
      { type: "text", text: "Objective: research foo and report back." },
    ],
    createdAt: 1_700_000_002_000,
    metadata: null,
    clientMessageId: null,
    finalized: 1,
  },
  {
    id: "msg-child-2",
    conversationId: "child-conv-1",
    role: "assistant",
    content: [{ type: "text", text: "I found that foo is a bar." }],
    createdAt: 1_700_000_003_000,
    metadata: null,
    clientMessageId: null,
    finalized: 1,
  },
];

useWorkspaceDatabase();
beforeAll(() => {
  createConversation({ id: "child-conv-1" });
  getDb()
    .insert(messages)
    .values(
      childMessages.map((m) => ({ ...m, content: JSON.stringify(m.content) })),
    )
    .run();
});

const { formatMessageSliceForTranscript } =
  await import("./transcript-formatter.js");

describe("formatMessageSliceForTranscript subagent labels", () => {
  test("embedded subagent transcripts render with generic role labels even when parent display names are provided", () => {
    const out = formatMessageSliceForTranscript(parentMessages, {
      assistantName: "Bob",
      userName: "Alice",
    });

    // Parent messages use the provided display names.
    expect(out).toContain("## Alice (2023-11-14 22:13:20)");
    expect(out).toContain("## Bob (2023-11-14 22:13:21)");

    // Subagent block headers must use generic labels — the child "user" message
    // is actually the parent assistant's objective, so labeling it "Alice"
    // would misattribute the assistant's tasking text to the human user.
    expect(out).toContain("### Subagent: research-foo (completed)");
    expect(out).toContain("> **User** (2023-11-14 22:13:22)");
    expect(out).toContain("> **Assistant** (2023-11-14 22:13:23)");
    expect(out).not.toContain("> **Alice**");
    expect(out).not.toContain("> **Bob**");
  });

  test("without display-name options, parent and subagent both use generic labels", () => {
    const out = formatMessageSliceForTranscript(parentMessages);

    expect(out).toContain("## User (2023-11-14 22:13:20)");
    expect(out).toContain("## Assistant (2023-11-14 22:13:21)");
    expect(out).toContain("> **User** (2023-11-14 22:13:22)");
    expect(out).toContain("> **Assistant** (2023-11-14 22:13:23)");
  });
});
