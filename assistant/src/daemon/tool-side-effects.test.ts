/**
 * Tool post-execution side effects: failures in a hook must not surface to the
 * caller.
 *
 * `runPostExecutionSideEffects` runs observation-and-notification work after a
 * tool executor returns, so a hook that throws must be swallowed and logged
 * rather than turning a successful tool call into a failed one.
 */

import { beforeEach, describe, expect, mock, test } from "bun:test";

import { createMockProvider } from "../__tests__/helpers/mock-provider.js";

const actualLogger = await import("../util/logger.js");
const mockLogWarn = mock((_obj: unknown, _msg: string) => {});
const mockLogInfo = mock((_obj: unknown, _msg: string) => {});
const mockLogError = mock((_obj: unknown, _msg: string) => {});
mock.module("../util/logger.js", () => ({
  ...actualLogger,
  getLogger: () => ({
    warn: mockLogWarn,
    info: mockLogInfo,
    error: mockLogError,
    debug: () => {},
    trace: () => {},
  }),
}));

const mockIsDoordashCommand = mock(() => false);
const mockUpdateDoordashProgress = mock(() => {});
const actualDoordashSteps = await import("./doordash-steps.js");
mock.module("./doordash-steps.js", () => ({
  ...actualDoordashSteps,
  isDoordashCommand: mockIsDoordashCommand,
  updateDoordashProgress: mockUpdateDoordashProgress,
}));

// ---------------------------------------------------------------------------
// Import after mocks: dynamic import ensures mock.module() calls above
// are registered before tool-side-effects.ts evaluates its top-level
// `const log = getLogger(...)`.
// ---------------------------------------------------------------------------

import type { SideEffectContext } from "./tool-side-effects.js";

const { runPostExecutionSideEffects } = await import("./tool-side-effects.js");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const { Conversation } = await import("./conversation.js");
const dummySideEffectCtx: SideEffectContext = {
  ctx: new Conversation(
    "tool-side-effect-test",
    createMockProvider([]).provider,
    "",
    () => {},
    process.cwd(),
  ),
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("doordash progress side effect", () => {
  beforeEach(() => {
    mockIsDoordashCommand.mockReset();
    mockUpdateDoordashProgress.mockReset();
    mockLogError.mockReset();
  });

  test("throwing updateDoordashProgress is swallowed and logged", async () => {
    mockIsDoordashCommand.mockReturnValue(true);
    mockUpdateDoordashProgress.mockImplementation(() => {
      throw new Error("doordash boom");
    });

    await expect(
      runPostExecutionSideEffects(
        "bash",
        { command: "order food" },
        { content: "{}", isError: false },
        dummySideEffectCtx,
      ),
    ).resolves.toBeUndefined();

    expect(mockUpdateDoordashProgress).toHaveBeenCalledTimes(1);
    expect(mockLogError).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: "bash" }),
      expect.stringContaining("DoorDash progress update failed"),
    );
  });
});
