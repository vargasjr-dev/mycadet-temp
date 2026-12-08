import { expect, spyOn, test } from "bun:test";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";

import { selectedAssistantId } from "@app/assistant/assistant-selection";
import { AssistantsPage } from "./assistants-page";

function AssistantDestination() {
  return <div>Opened {selectedAssistantId(useLocation().state)}</div>;
}

test("manages and returns to the assistant named in the URL", async () => {
  const lookup = async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(
      input instanceof Request ? input.url : String(input),
      "https://app.example",
    );
    switch (url.pathname) {
      case "/v1/assistants/":
        return Response.json({
          status: "selection",
          assistants: [
            { id: "a-1", name: "Scully" },
            { id: "a-2", name: "Mulder" },
          ],
        });
      case "/v1/assistants/a-2/":
        return Response.json({
          status: "ready",
          assistant: { id: "a-2", version: "0.14.2-dev.1" },
        });
      case "/v1/assistants/a-2/restart/":
        return new Response(null, { status: 204 });
      case "/v1/assistants/a-2/backups/":
        return Response.json({ backups: [] });
      case "/v1/releases/":
        return Response.json([
          { version: "0.14.2-dev.2" },
          { version: "0.15.0" },
        ]);
      default:
        return new Response(null, { status: 404 });
    }
  };
  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(lookup, { preconnect: fetch.preconnect }),
  );
  try {
    render(
      <MemoryRouter initialEntries={["/account/assistants/a-2"]}>
        <Routes>
          <Route
            path="/account/assistants/:assistantId"
            element={<AssistantsPage />}
          />
          <Route path="/assistant" element={<AssistantDestination />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(
      await screen.findByRole("heading", { name: "Manage Mulder" }),
    ).toBeTruthy();
    expect(await screen.findByText("0.14.2-dev.1")).toBeTruthy();
    expect(await screen.findByText("0.14.2-dev.2 (latest)")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Restart" }));
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "Restart",
      }),
    );
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/v1/assistants/a-2/restart/", {
        method: "POST",
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Back to assistant" }));
    expect(screen.getByText("Opened a-2")).toBeTruthy();
  } finally {
    cleanup();
    fetchMock.mockRestore();
  }
});
