import { test, expect, afterEach, spyOn } from "bun:test";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";

afterEach(() => {
  cleanup();
  (globalThis.fetch as ReturnType<typeof spyOn>).mockRestore?.();
});

function mockResolution(payload: unknown, status = 200) {
  return spyOn(globalThis, "fetch").mockImplementation(async () => {
    return new Response(status === 200 ? JSON.stringify(payload) : "", {
      status,
      headers: { "content-type": "application/json" },
    });
  });
}

function renderStartup() {
  const { StartupPage } = require("@app/shell/startup-page");
  const router = createMemoryRouter(
    [{ path: "/", Component: StartupPage }],
    { initialEntries: ["/"] },
  );
  render(<RouterProvider router={router} />);
}

test("an unauthenticated resolution lands on the welcome front door", async () => {
  mockResolution({}, 401);
  renderStartup();
  await waitFor(() => {
    expect(screen.queryByText("Welcome to Cadet")).not.toBeNull();
  });
});

test("an empty resolution lands on the welcome front door", async () => {
  mockResolution({ status: "empty" });
  renderStartup();
  await waitFor(() => {
    expect(screen.queryByText("Welcome to Cadet")).not.toBeNull();
  });
});
