import type { Evidence } from "../trial.js";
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
  const target: Evidence = { events: [] };
  collect(output, scenario, target);
  expect(target).toEqual(evidence);
  expect(() =>
    collect(output, { ...scenario, prompt: "Another" }, target),
  ).toThrow("different scenario");
  expect(() =>
    collect(
      JSON.stringify({ scenario, evidence: { events: [] } }),
      scenario,
      target,
    ),
  ).toThrow("Missing");
});

test("guest errors preserve partial evidence", () => {
  const target: Evidence = { events: [] };
  const output = JSON.stringify({
    scenario,
    evidence: { events: [{ seq: 1 }] },
    error: "offline",
  });
  expect(() => collect(output, scenario, target)).toThrow("offline");
  expect(target.events).toEqual([{ seq: 1 }]);
});
