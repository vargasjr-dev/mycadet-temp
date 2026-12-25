/**
 * Tests for the memory plugin's `post-compact` hook.
 *
 * The hook re-applies runtime injections onto the compacted continuation
 * history. Its blocks are never persisted (the captured blocks are dropped,
 * and every message in the base predates the compaction's
 * `historyStrippedAt` marker), so it must run the assembly as a
 * `reinjection`: runtime assembly then withholds the memory-v3 sections
 * injector's residency commit, keeping the section store from claiming a
 * copy a restart cannot rehydrate.
 *
 */
import { beforeEach, describe, expect, test } from "bun:test";

import type { PostCompactContext } from "@mycadet/plugin-api";

import { useConversationRegistry } from "../../../../__tests__/helpers/conversation-registry.js";
import type { Message } from "../../../../providers/types.js";

const { register } = useConversationRegistry();
const { default: postCompact } = await import("./post-compact.js");

function makeContext(history: Message[]): PostCompactContext {
  return {
    history,
    requestId: "req-1",
    conversationId: "conv-post-compact",
    isNonInteractive: false,
    modelProfileKey: "profile-1",
    logger: {
      debug() {},
      info() {},
      warn() {},
      error() {},
    },
    broadcast: () => {},
  };
}

describe("memory post-compact hook", () => {
  beforeEach(() => {
    register("conv-post-compact", {
      getTurnOrRestingTrust: () => ({
        trustClass: "guardian",
        sourceChannel: "cadet",
      }),
      currentActiveSurfaceId: "sf_1",
      surfaceState: new Map([
        [
          "sf_1",
          { surfaceType: "dynamic_page", data: { html: "<div>test</div>" } },
        ],
      ]),
    });
  });
  test("re-applies the injections as a reinjection assembly onto the tail-stripped base and writes the result back", async () => {
    const history: Message[] = [
      { role: "user", content: [{ type: "text", text: "earlier" }] },
      { role: "assistant", content: [{ type: "text", text: "reply" }] },
      {
        role: "user",
        content: [
          { type: "text", text: "<memory>\nfrozen sections\n</memory>" },
          { type: "text", text: "tool result" },
        ],
      },
    ];
    const ctx = makeContext(history);

    await postCompact(ctx);

    expect(ctx.history.slice(0, 2)).toEqual(history.slice(0, 2));
    const tail = JSON.stringify(ctx.history[2].content);
    expect(tail).not.toContain("frozen sections");
    expect(tail).toContain("tool result");
    expect(tail).toContain("<active_workspace>");
  });

  test("forwards the overflow ladder's injection downgrade as the assembly mode", async () => {
    const ctx: PostCompactContext = {
      ...makeContext([
        { role: "user", content: [{ type: "text", text: "continue" }] },
      ]),
      injectionMode: "minimal",
    };

    await postCompact(ctx);

    const tail = JSON.stringify(ctx.history.at(-1)?.content);
    expect(tail).not.toContain("<active_workspace>");
    expect(tail).toContain("continue");
  });
});
