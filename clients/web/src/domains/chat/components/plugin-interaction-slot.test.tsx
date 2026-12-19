import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { PluginInteractionCard } from "./plugin-interaction-slot";

afterEach(cleanup);

function renderPrompt() {
  const decisions: unknown[] = [];
  render(
    <PluginInteractionCard
      prompt={{
        requestId: "one",
        title: "Save <b>this</b>?",
        fields: [{ type: "textarea", name: "feedback", value: "Original" }],
        accept: { label: "Teach Cadet" },
        dismiss: { label: "Just this once" },
      }}
      submit={async (decision) => {
        decisions.push(decision);
      }}
    />,
  );
  return decisions;
}
test("renders markup literally and submits only the explicitly accepted edit", () => {
  const decisions = renderPrompt();
  const input = screen.getByRole("textbox", { name: "Save <b>this</b>?" });
  expect(screen.getByDisplayValue("Original")).toBe(input);
  const accept = screen.getByRole("button", { name: "Teach Cadet" });
  fireEvent.change(input, { target: { value: " " } });
  expect(accept.hasAttribute("disabled")).toBe(true);
  fireEvent.change(input, { target: { value: "Edited" } });
  expect(decisions).toEqual([]);
  fireEvent.click(accept);
  expect(decisions).toEqual([{ accepted: true, text: "Edited" }]);
});
test("dismissal omits the draft", () => {
  const decisions = renderPrompt();
  fireEvent.click(screen.getByRole("button", { name: "Just this once" }));
  expect(decisions).toEqual([{ accepted: false }]);
});
