import { test, expect, afterEach, spyOn, mock } from "bun:test";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";

// The landing asks the native bridge; happy-dom has no Capacitor runtime.
// The module mock is set before the import below (bun's mock.module is not
// retroactive for already-evaluated modules).
let nativeVerdict: { kind: "notNative" } | { kind: "native"; configured: boolean } =
  { kind: "notNative" };
mock.module("@app/runtime/self-hosted-servers", () => ({
  nativeConfiguredOrigin: () => Promise.resolve(nativeVerdict),
}));

const { StartupPage } = await import("@app/shell/startup-page");

const fetchSpy = spyOn(globalThis, "fetch");

afterEach(() => {
  cleanup();
  fetchSpy.mockReset();
  nativeVerdict = { kind: "notNative" };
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

test("an unauthenticated web resolution keeps the pair page", async () => {
  mockResolution({}, 401);
  renderStartup();
  await waitFor(() => {
    expect(fetchSpy).toHaveBeenCalled();
  });
  // The bridge says not native — the pair page is the landing. The welcome
  // never mounts; the route swap is the component's own effect.
  expect(screen.queryByText("Welcome to Cadet")).toBeNull();
});

test("an unauthenticated fresh native device lands on the welcome front door", async () => {
  nativeVerdict = { kind: "native", configured: false };
  mockResolution({}, 401);
  renderStartup();
  await waitFor(() => {
    expect(screen.queryByText("Welcome to Cadet")).not.toBeNull();
  });
});

test("an unauthenticated native device with a configured origin pairs", async () => {
  nativeVerdict = { kind: "native", configured: true };
  mockResolution({}, 401);
  renderStartup();
  await waitFor(() => {
    expect(screen.queryByText("Welcome to Cadet")).toBeNull();
  });
});

test("an empty resolution lands on the welcome front door", async () => {
  mockResolution({ status: "empty" });
  renderStartup();
  await waitFor(() => {
    expect(screen.queryByText("Welcome to Cadet")).not.toBeNull();
  });
});
