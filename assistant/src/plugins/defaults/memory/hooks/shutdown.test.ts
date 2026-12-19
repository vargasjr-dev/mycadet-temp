import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";

import * as poll from "../../../../daemon/skill-memory-refresh.js";
import { createQdrantManager } from "../../../../persistence/embeddings/qdrant-manager.js";
import * as worker from "../worker-control.js";
import memoryShutdown from "./shutdown.js";
afterEach(() => mock.restore());
describe("memory shutdown hook", () => {
  test("stops the memory jobs worker and Qdrant", async () => {
    const stopWorker = spyOn(worker, "stopMemoryWorkerProcess").mockReturnValue(
      { status: "not_running" },
    );
    const stopPoll = spyOn(
      poll,
      "stopWorkspaceSkillMdMtimePoll",
    ).mockImplementation(() => {});
    const manager = createQdrantManager({ url: "http://127.0.0.1:6333" });
    const stop = spyOn(manager, "stop").mockResolvedValue(undefined);
    await memoryShutdown({
      assistantVersion: "0.0.0-test",
      reason: "shutdown",
    });
    expect(stopWorker).toHaveBeenCalledTimes(1);
    expect(stopPoll).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
  });
});
