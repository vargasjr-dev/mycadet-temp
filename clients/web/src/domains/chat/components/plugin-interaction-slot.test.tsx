import { afterEach, expect, spyOn, test } from "bun:test";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import * as interactions from "@/domains/chat/api/interactions";
import { useConversationSync } from "@/hooks/use-conversation-sync";
import { pendingInteractionsQuery } from "@/domains/chat/hooks/use-pending-interactions";
import { publish } from "@/lib/event-bus";
import { useResolvedAssistantStore } from "@/stores/resolved-assistant-store";

import {
  PluginInteractionSlot,
  PluginInteractionCard,
} from "./plugin-interaction-slot";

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

test("hydrates, follows only this conversation's plugin events and repairs missed events on reconnect", async () => {
  function Chat() {
    useConversationSync("asst");
    return <PluginInteractionSlot conversationId="here" />;
  }
  const client = new QueryClient();
  useResolvedAssistantStore.getState().setAssistantId("asst");
  const read = spyOn(interactions, "getPendingInteractions")
    .mockResolvedValueOnce({ pendingPlugin: null })
    .mockResolvedValueOnce({
      pendingPlugin: {
        requestId: "new",
        title: "Teach?",
        fields: [{ type: "textarea", name: "feedback", value: "Edited" }],
        accept: { label: "Save" },
        dismiss: { label: "Cancel" },
      },
    })
    .mockResolvedValue({ pendingPlugin: null });
  function changed(id: string) {
    publish("sse.event", {
      id,
      emittedAt: new Date().toISOString(),
      message: {
        type: "sync_changed",
        tags: [`conversation:${id}:pending-interactions`],
      },
    });
  }
  try {
    render(
      <QueryClientProvider client={client}>
        <Chat />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(read).toHaveBeenCalledWith("asst", "here"));
    await client.fetchQuery(pendingInteractionsQuery("asst", "here"));
    changed("elsewhere");
    expect(read).toHaveBeenCalledTimes(1);
    changed("here");
    await screen.findByDisplayValue("Edited");
    publish("sse.opened", { assistantId: "asst", cause: "resume" });
    await waitFor(() =>
      expect(screen.queryAllByDisplayValue("Edited").length).toBe(0),
    );
    expect(read).toHaveBeenCalledTimes(3);
    publish("sse.event", {
      id: "resolved",
      emittedAt: new Date().toISOString(),
      message: {
        type: "interaction_resolved",
        kind: "plugin",
        conversationId: "here",
        requestId: "new",
        state: "approved",
      },
    });
    await waitFor(() => expect(read).toHaveBeenCalledTimes(4));
  } finally {
    cleanup();
    client.clear();
    read.mockRestore();
    useResolvedAssistantStore.getState().resetAssistant();
  }
});
