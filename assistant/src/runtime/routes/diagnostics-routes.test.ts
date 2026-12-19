import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { z } from "zod";

import type { DictationProfile } from "../../daemon/dictation-profile-store.js";
import * as profiles from "../../daemon/dictation-profile-store.js";
import * as providers from "../../providers/provider-send-message.js";
import { computeMaxTokens, ROUTES } from "./diagnostics-routes.js";

const toolChoiceSchema = z.object({
  type: z.literal("tool"),
  name: z.string(),
});
const toolSchema = z.object({ properties: z.record(z.string(), z.unknown()) });
let profile: DictationProfile;
let nextToolInput: { mode?: string; kind?: string; text?: string } | null;
let providerAvailable: boolean;
let providerFails: boolean;
let providerResolutions: number;
let requestedProperties: Record<string, unknown> | undefined;

let forcedTool: string | undefined;
beforeEach(() => {
  profile = { id: "general", name: "General" };
  nextToolInput = { mode: "dictation", text: "We should ship it." };
  providerAvailable = true;
  providerFails = false;
  providerResolutions = 0;
  requestedProperties = undefined;
  forcedTool = undefined;
  spyOn(profiles, "resolveProfile").mockImplementation(() => ({
    profile,
    source: "default",
  }));
  spyOn(providers, "getConfiguredProvider").mockImplementation(async () => {
    providerResolutions++;
    if (!providerAvailable) {
      return null;
    }
    return {
      name: "dictation-test",
      sendMessage: async (_messages, options) => {
        if (providerFails) {
          throw new Error("Provider unavailable");
        }
        forcedTool = toolChoiceSchema.safeParse(options?.config?.tool_choice)
          .data?.name;
        requestedProperties = toolSchema.safeParse(
          options?.tools?.[0]?.input_schema,
        ).data?.properties;
        return {
          content: nextToolInput
            ? [
                {
                  type: "tool_use",
                  id: "tool-1",
                  name: forcedTool ?? "process_dictation",
                  input: nextToolInput,
                },
              ]
            : [{ type: "text", text: "Rewritten text." }],
          model: "test",
          usage: { inputTokens: 1, outputTokens: 1 },
          stopReason: nextToolInput ? "tool_use" : "end_turn",
        };
      },
    };
  });
});
afterEach(() => mock.restore());

const route = ROUTES.find((entry) => entry.operationId === "dictation_post")!;

async function dictate(
  transcription: string,
  context: { cursorInTextField?: boolean; selectedText?: string } = {
    cursorInTextField: true,
  },
) {
  return z
    .looseObject({
      text: z.string(),
      mode: z.string(),
      actionPlan: z.string().optional(),
    })
    .parse(
      await route.handler({
        body: { transcription, context },
      }),
    );
}

describe("dictation preserves recognized words", () => {
  test.each([
    "I think we probably shouldn't ship it, at least not yet.",
    "Um, I don't, I don't want to say yes. Maybe next week?",
    "First onions, then tomatoes. Actually, no tomatoes.",
    "  Please don't send that.\nI mean it.  ",
    "send me the draft, but don't send it to anyone else",
  ])(
    "preserves text-field dictation despite an attempted model rewrite: %s",
    async (words) => {
      expect(await dictate(words)).toMatchObject({
        mode: "dictation",
        text: words,
      });
      expect(providerResolutions).toBe(1);
    },
  );

  test("a style profile cannot automatically rewrite ordinary dictation", async () => {
    profile.stylePrompt = "Make every sentence confident and professional.";
    const words = "I guess maybe we shouldn't do this.";

    expect(await dictate(words)).toMatchObject({ text: words });
    expect(providerResolutions).toBe(1);
  });

  test("whitespace-only selection is ordinary dictation", async () => {
    expect(
      await dictate("Don't change my words.", {
        cursorInTextField: true,
        selectedText: "  \n ",
      }),
    ).toMatchObject({ mode: "dictation", text: "Don't change my words." });
    expect(providerResolutions).toBe(1);
  });

  test("keeps explicitly configured snippet and dictionary replacements", async () => {
    profile.snippets = [
      { trigger: "my sign off", expansion: "Thanks, user one" },
    ];
    profile.dictionary = [{ spoken: "user one", written: "Example User" }];

    expect(await dictate("Maybe later. my sign off")).toMatchObject({
      mode: "dictation",
      text: "Maybe later. Thanks, Example User",
    });
    expect(providerResolutions).toBe(1);
  });

  test("classification outside a text field cannot supply replacement text", async () => {
    const words = "I think we probably shouldn't ship it.";

    expect(await dictate(words, {})).toMatchObject({
      mode: "dictation",
      text: words,
    });
    expect(providerResolutions).toBe(1);
    expect(Object.keys(requestedProperties ?? {})).toEqual(["mode"]);
  });

  test.each([true, false])(
    "action classification preserves the original command with cursorInTextField=%s",
    async (cursorInTextField) => {
      nextToolInput = { mode: "action", text: "Send the files." };
      profile.snippets = [{ trigger: "files", expansion: "all files" }];
      const words = "Send the files, but not the private ones.";

      expect(await dictate(words, { cursorInTextField })).toMatchObject({
        mode: "action",
        text: words,
        actionPlan: `User wants to: ${words}`,
      });
    },
  );

  test.each([
    "missing-provider",
    "provider-error",
    "missing-tool",
    "invalid-mode",
  ])("classification fallback preserves words when %s", async (failure) => {
    providerAvailable = failure !== "missing-provider";
    providerFails = failure === "provider-error";
    nextToolInput = failure === "missing-tool" ? null : { mode: "invalid" };
    const words = "I don't think that's what I meant, you know?";

    expect(await dictate(words, {})).toMatchObject({
      mode: "dictation",
      text: words,
    });
  });
});

describe("selected-text output budget", () => {
  test("reserves space for the edit and tool-call JSON", () => {
    expect(computeMaxTokens(900)).toBeGreaterThan(600);
    expect(computeMaxTokens(5)).toBe(512);
  });
});

const SELECTION = "Please send me the files.";

async function speakOverSelection(transcription: string) {
  return z.looseObject({ text: z.string(), mode: z.string() }).parse(
    await route.handler({
      body: {
        transcription,
        context: {
          bundleIdentifier: "com.example.mail",
          appName: "Example Mail",
          windowTitle: "New Message",
          selectedText: SELECTION,
          cursorInTextField: true,
        },
      },
    }),
  );
}

describe("dictation command mode", () => {
  test("answers an instruction with the edit", async () => {
    nextToolInput = { kind: "edit", text: "Could you send the files over?" };

    const result = await speakOverSelection("make this friendlier");

    expect(forcedTool).toBe("transform_selection");
    expect(result).toMatchObject({
      mode: "command",
      text: "Could you send the files over?",
    });
  });

  test("answers a question with the words as they were", async () => {
    nextToolInput = { kind: "answer", text: "" };

    const result = await speakOverSelection("what does this mean");

    expect(result).toMatchObject({
      mode: "question",
      text: "what does this mean",
    });
  });

  test("an edit with nothing in it is a question", async () => {
    nextToolInput = { kind: "edit", text: "  " };

    const result = await speakOverSelection("is this right");

    expect(result.mode).toBe("question");
  });

  test("a model that answers in prose hands the selection back unchanged", async () => {
    nextToolInput = null;

    const result = await speakOverSelection("make this friendlier");

    expect(result).toMatchObject({ mode: "command", text: SELECTION });
  });
});
