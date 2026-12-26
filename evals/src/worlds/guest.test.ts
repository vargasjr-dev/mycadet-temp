import { expect, test } from "bun:test";
import { qwen, opus } from "../profile.js";
import { collect, encodeRequest } from "./guest.js";

const scenario = { id: "example", prompt: "Hi" };

test("guest evidence is validated and scoped to the requested scenario", () => {
  const evidence = {
    events: [{ seq: 1 }],
    receipt: { accepted: true, messageId: "a" },
    reply: "Hello",
  };
  const output = JSON.stringify({
    scenario,
    profile: qwen.id,
    evidence: { ...evidence, status: "completed", world: "bare" },
  });
  expect(collect(output, scenario, qwen)).toEqual(evidence);
  expect(() =>
    collect(output, { ...scenario, prompt: "Another" }, qwen),
  ).toThrow("different scenario");
  expect(() =>
    collect(
      JSON.stringify({
        scenario,
        profile: qwen.id,
        evidence: { events: "bad" },
      }),
      scenario,
      qwen,
    ),
  ).toThrow();
});

test("guest errors preserve partial evidence", () => {
  const evidence = { events: [{ seq: 1 }], error: "offline" };
  expect(
    collect(
      JSON.stringify({ scenario, profile: qwen.id, evidence }),
      scenario,
      qwen,
    ),
  ).toEqual(evidence);
});

test("guest requests identify the selected profile and reject mismatched replies", () => {
  const input = JSON.parse(
    Buffer.from(encodeRequest(scenario, opus), "base64").toString(),
  );
  expect(input).toEqual({ scenario, profile: "opus-5.6" });
  const output = JSON.stringify({ ...input, evidence: { events: [] } });
  expect(() => collect(output, scenario, qwen)).toThrow("different profile");
});
