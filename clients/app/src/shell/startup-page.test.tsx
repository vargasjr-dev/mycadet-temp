import { test, expect, afterEach, spyOn } from "bun:test";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { StartupPage } from "@app/shell/startup-page";

const fetchSpy = spyOn(globalThis, "fetch");

afterEach(() => {
  cleanup();
  fetchSpy.mockReset();
});

function mockResolution(payload: unknown, status = 200) {
  fetchSpy.mockResolvedValue(
    new Response(status === 200 ? JSON.stringify(payload) : "", {
      status,
      headers: { "content-type": "application/json" },
    }),
  );
}

function renderStartup() {
  const router = createMemoryRouter([{ path: "/", Component: StartupPage }], {
    initialEntries: ["/"],
  });
  render(<RouterProvider router={router} />);
}

test("an unauthenticated resolution keeps the pair page", async () => {
  mockResolution({}, 401);
  renderStartup();
  await waitFor(() => {
    expect(fetchSpy).toHaveBeenCalled();
  });
  // The pairing page is the landing; the welcome never mounts.
  expect(screen.queryByText("Welcome to Cadet")).toBeNull();
});

test("an empty resolution lands on the welcome front door", async () => {
  mockResolution({ status: "empty" });
  renderStartup();
  await waitFor(() => {
    expect(screen.queryByText("Welcome to Cadet")).not.toBeNull();
  });
});
