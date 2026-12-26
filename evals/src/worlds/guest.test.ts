import { expect, test } from "bun:test";
import { profiles } from "../profile.js";
import { collect, encodeRequest } from "./guest.js";

const profile = profiles[0];
const scenario = { id: "example", prompt: "Hi" };

test("guest evidence is validated and scoped to the requested scenario", () => {
  const evidence = {
    events: [{ seq: 1 }],
    receipt: { accepted: true, messageId: "a" },
    reply: "Hello",
  };
  const output = JSON.stringify({
    scenario,
    profile,
    evidence: { ...evidence, status: "completed", world: "bare" },
  });
  expect(collect(output, scenario, profile)).toEqual(evidence);
  expect(() =>
    collect(output, { ...scenario, prompt: "Another" }, profile),
  ).toThrow("different scenario");
  expect(() =>
    collect(
      JSON.stringify({ scenario, profile, evidence: { events: "bad" } }),
      scenario,
      profile,
    ),
  ).toThrow();
});

test("guest errors preserve partial evidence", () => {
  const evidence = { events: [{ seq: 1 }], error: "offline" };
  expect(
    collect(JSON.stringify({ scenario, profile, evidence }), scenario, profile),
  ).toEqual(evidence);
});

test("guest requests carry the selected model and reject mismatched replies", () => {
  const input = JSON.parse(
    Buffer.from(encodeRequest(scenario, profiles[1]), "base64").toString(),
  );
  expect(input.profile).toEqual({
    id: profiles[1].id,
    model: profiles[1].model,
  });
  const output = JSON.stringify({ ...input, evidence: { events: [] } });
  expect(() => collect(output, scenario, profiles[0])).toThrow(
    "different profile",
  );
});
