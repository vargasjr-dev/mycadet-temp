import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";

let dir: string;
const conversationId = "gym-test";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gym-test-"));
  for (const name of ["bin", "src"]) {
    cpSync(join(import.meta.dir, "..", name), join(dir, name), {
      recursive: true,
    });
  }
  // Capture the proposal at the public plugin API boundary.
  const api = join(dir, "node_modules", "@mycadet", "plugin-api");
  mkdirSync(api, { recursive: true });
  // Mirror the workspace's shared Zod link when running from a checkout.
  const zod = require.resolve("zod/package.json", {
    paths: [import.meta.dir, join(import.meta.dir, "../../../assistant")],
  });
  symlinkSync(dirname(zod), join(dir, "node_modules", "zod"), "dir");
  writeFileSync(
    join(api, "index.js"),
    "export const requestInteraction = async request => request;",
  );
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function gym(args: string[], input?: unknown) {
  return spawnSync(join(dir, "bin", "gym"), args, {
    env: { ...process.env, __CONVERSATION_ID: conversationId },
    encoding: "utf8",
    input: JSON.stringify(input),
  });
}

test("proposals leave no lesson on dismissal and save the first accepted wording once", () => {
  const draft = "Make lunch longer.";
  const result = gym(["lessons", "propose", "--feedback", draft]);
  expect(result.status).toBe(0);
  const proposal = JSON.parse(result.stdout);
  expect(proposal.fields).toEqual([
    { type: "textarea", name: "feedback", value: draft },
  ]);
  expect(proposal.dismiss.command).toBeUndefined();
  const lessons = join(dir, "data", "lessons");
  expect(existsSync(lessons)).toBe(false);

  const [bin, ...args] = proposal.accept.command;
  expect(bin).toBe("gym");
  const text = 'Default "lunch" to 60 minutes.\nLeave other events alone.';
  const response = {
    accepted: true,
    requestId: crypto.randomUUID(),
    messageId: crypto.randomUUID(),
    conversationId,
    values: { feedback: text },
  };
  expect(gym(args, response).status).toBe(0);
  const file = response.requestId + ".json";
  const read = () => readFileSync(join(lessons, file), "utf8");
  const saved = read();
  expect(JSON.parse(saved)).toEqual({
    id: response.requestId,
    createdAt: expect.any(String),
    conversationId,
    messageId: response.messageId,
    feedback: { type: "tell", text },
  });
  expect(
    gym(args, { ...response, values: { feedback: "Changed" } }).status,
  ).toBe(0);
  expect(read()).toBe(saved);
  expect(readdirSync(lessons)).toEqual([file]);
});

test("rejects blank proposals and invalid callbacks", () => {
  expect(gym(["lessons", "propose", "--feedback", " "]).status).toBe(1);
  const valid = {
    accepted: true,
    requestId: crypto.randomUUID(),
    messageId: crypto.randomUUID(),
    conversationId,
    values: { feedback: "Valid feedback" },
  };
  for (const override of [
    { requestId: "../outside" },
    { messageId: "bad-id" },
    { conversationId: "other" },
    { accepted: false },
    { values: { feedback: "  " } },
    { values: { feedback: "x".repeat(4097) } },
  ]) {
    const result = gym(["lessons", "accept"], { ...valid, ...override });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Invalid lesson acceptance");
  }
  expect(existsSync(join(dir, "data"))).toBe(false);
});

test("help leads Cadet from Gym to a proposal without submitting one", () => {
  for (const [args, hint] of [
    [["--help"], "gym lessons --help"],
    [["lessons", "--help"], "gym lessons propose --help"],
    [["lessons", "propose", "--help"], "--feedback 'Default lunch"],
  ] as const) {
    const result = gym([...args]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(hint);
    expect(result.stdout).not.toContain("lessons accept");
  }
});
