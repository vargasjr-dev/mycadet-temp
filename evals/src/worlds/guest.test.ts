import { expect, test } from "bun:test";
import { collect } from "./guest.js";

const scenario = { id: "example", prompt: "Hi" };

test("guest evidence is validated and scoped to the requested scenario", () => {
  const evidence = {
    events: [{ seq: 1 }],
    receipt: { accepted: true, messageId: "a" },
    reply: "Hello",
  };
  const output = JSON.stringify({
    scenario,
    evidence: { ...evidence, status: "completed", world: "bare" },
  });
  expect(collect(output, scenario)).toEqual(evidence);
  expect(() => collect(output, { ...scenario, prompt: "Another" })).toThrow(
    "different scenario",
  );
  expect(() =>
    collect(
      JSON.stringify({ scenario, evidence: { events: "bad" } }),
      scenario,
    ),
  ).toThrow();
});

test("guest errors preserve partial evidence", () => {
  const evidence = { events: [{ seq: 1 }], error: "offline" };
  expect(collect(JSON.stringify({ scenario, evidence }), scenario)).toEqual(
    evidence,
  );
});
