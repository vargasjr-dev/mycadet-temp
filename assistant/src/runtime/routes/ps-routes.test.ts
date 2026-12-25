/** Exercise the real tree builder against a fixed OS process table. */
import { ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import * as processTable from "../../util/process-table.js";
import { trackToolProcess } from "../../util/tool-process-context.js";

let unavailable = false;
let restore: () => void;
beforeEach(() => {
  unavailable = false;
  const table = spyOn(processTable, "listProcessTableAsync").mockImplementation(
    async () => {
      if (unavailable) {
        throw new Error("no /proc and ps unavailable");
      }
      return [
        { pid: process.pid, ppid: 1, command: "bun run /app/daemon/main.ts" },
        { pid: process.pid + 1, ppid: process.pid, command: "qdrant" },
        {
          pid: process.pid + 2,
          ppid: process.pid,
          command: "bun run /app/plugins/defaults/memory/worker.ts",
        },
        {
          pid: process.pid + 3,
          ppid: process.pid + 2,
          command: "embed-helper",
        },
        { pid: process.pid + 4, ppid: 1, command: "credential-executor" },
      ];
    },
  );
  restore = () => table.mockRestore();
});
afterEach(() => restore());

const { ROUTES, psResponseSchema } = await import("./ps-routes.js");

function getHandler() {
  const route = ROUTES.find((r) => r.operationId === "ps");
  if (!route) {
    throw new Error("ps route not registered");
  }
  return async () => psResponseSchema.parse(await route.handler({}));
}

type ProcessNode = Awaited<
  ReturnType<ReturnType<typeof getHandler>>
>["processes"][number];

describe("ps route handler", () => {
  test("maps the process tree to running ProcessEntry nodes", async () => {
    const child = new ChildProcess();
    Object.defineProperty(child, "pid", { value: process.pid + 2 });
    trackToolProcess(child, { toolName: "bash", conversationId: "conv-123" });
    let processes;
    try {
      ({ processes } = await getHandler()());
    } finally {
      child.emit("close");
    }

    // Only real OS processes appear.
    expect(processes).toHaveLength(1);
    const root = processes[0];
    // The route must surface the daemon's node as "assistant", not the
    // entry-script name the tree builder derives ("daemon-main").
    expect(root.name).toBe("assistant");
    expect(root.status).toBe("running");
    expect(root.info).toBe(`pid ${process.pid}`);
    expect(root.children).toHaveLength(2);
    expect(root.children?.[0]).toMatchObject({ pid: process.pid + 1 });
    expect(root.children?.[1]).toMatchObject({
      tool: { toolName: "bash", conversationId: "conv-123" },
      children: [{ tool: { toolName: "bash", conversationId: "conv-123" } }],
    });
    expect(JSON.stringify(processes)).not.toContain("credential-executor");
  });

  test("includes the memory worker as a descendant with its own children", async () => {
    const { processes } = await getHandler()();
    const names = JSON.stringify(processes);

    expect(names).toContain("memory-worker");
    expect(names).toContain("embed-helper");
  });

  test("carries each node's plugin/workspace origin onto the wire shape", async () => {
    const { processes } = await getHandler()();
    const root = processes[0];
    expect(root.origin).toBe("workspace");

    const byName = new Map<string, string>();
    const walk = (n: {
      name: string;
      origin: string;
      children?: ProcessNode[];
    }) => {
      byName.set(n.name, n.origin);
      for (const c of n.children ?? []) {
        walk(c);
      }
    };
    walk(root);

    expect(byName.get("qdrant")).toBe("workspace");
    expect(byName.get("memory-worker")).toBe("plugin:default-memory");
    expect(byName.get("embed-helper")).toBe("workspace");
  });

  test("every node is reported as running with a pid info field", async () => {
    const { processes } = await getHandler()();
    const walk = (n: {
      status: string;
      info?: string;
      pid?: number;
      children?: ProcessNode[];
    }): void => {
      expect(n.status).toBe("running");
      expect(n.info).toMatch(/^pid \d+$/);
      for (const c of n.children ?? []) {
        walk(c);
      }
    };
    walk(processes[0]);
  });

  test("falls back to a lone assistant node when enumeration fails", async () => {
    unavailable = true;

    const { processes } = await getHandler()();

    expect(processes).toHaveLength(1);
    expect(processes[0]).toEqual({
      name: "assistant",
      status: "running",
      origin: "workspace",
      info: `pid ${process.pid}`,
      pid: process.pid,
    });
    expect(JSON.stringify(processes)).not.toContain("rpc session");
  });
});
