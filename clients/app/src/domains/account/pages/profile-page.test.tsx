import { afterEach, expect, mock, test } from "bun:test";
import {
  cleanup,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";

import type { AssistantChoicesState } from "@app/assistant/use-assistant-choices";
import type { AccountUser } from "@app/stores/auth-state";

const startAuthFlow = mock(async () => {});
const setState = mock((_value: unknown) => {});

// Typed against the real unions so a contract change fails here first.
const choicesState: { current: AssistantChoicesState } = {
  current: { status: "loading" },
};
const authState: { current: { isAuthenticated: boolean; user: AccountUser | null } } =
  {
    current: {
      isAuthenticated: true,
      user: {
        kind: "cloud",
        id: "user-1",
        username: null,
        email: "operator@cadet.dev",
        isStaff: false,
        firstName: "Ada",
        lastName: "Lovelace",
      },
    },
  };

mock.module("@app/assistant/use-assistant-choices", () => {
  function useAssistantChoicesMock() {
    return { state: choicesState.current, retry: setState };
  }
  return { useAssistantChoices: useAssistantChoicesMock };
});
mock.module("@app/lib/auth/auth-flow", () => ({
  startAuthFlow,
}));
mock.module("@app/stores/auth-store", () => ({
  useIsAuthenticated: () => authState.current.isAuthenticated,
  useIsSessionInitializing: () => false,
  useAuthStore: {
    use: {
      user: () => authState.current.user,
      logout: () => async () => {},
    },
  },
}));

const { ProfilePage } = await import("./profile-page");

afterEach(() => {
  cleanup();
  authState.current = {
    isAuthenticated: true,
    user: {
      kind: "cloud",
      id: "user-1",
      username: null,
      email: "operator@cadet.dev",
      isStaff: false,
      firstName: "Ada",
      lastName: "Lovelace",
    },
  };
  choicesState.current = { status: "loading" };
});

function renderProfile() {
  return render(
    <MemoryRouter>
      <ProfilePage />
    </MemoryRouter>,
  );
}

test("the signed-in profile shows the operator's identity rows", () => {
  renderProfile();
  expect(screen.getAllByText("Ada Lovelace").length).toBeGreaterThan(0);
  expect(screen.getByText("operator@cadet.dev")).toBeTruthy();
  expect(screen.getByText("user-1")).toBeTruthy();
});

test("a missing name falls back to the username, then the email", () => {
  authState.current = {
    ...authState.current,
    user: {
      kind: "cloud",
      id: "user-1",
      username: "ada",
      email: "operator@cadet.dev",
      isStaff: false,
      firstName: "",
      lastName: "",
    },
  };
  renderProfile();
  expect(screen.getAllByText("ada").length).toBeGreaterThan(0);
});

test("assistant rows deep-link their management surface", () => {
  choicesState.current = {
    status: "selection",
    assistants: [
      {
        id: "a-1",
        name: "Scully",
        avatar_url: null,
        created: "2026-05-04T10:00:00Z",
      },
      {
        id: "a-2",
        name: "X",
        avatar_url: null,
        created: null,
      },
    ],
  };
  renderProfile();
  const row = screen.getByText("Scully").closest("a");
  expect(row?.getAttribute("href")).toBe("/account/assistants/a-1");
  expect(screen.getByText("X").closest("a")?.getAttribute("href")).toBe(
    "/account/assistants/a-2",
  );
  // A row with no hatch date renders no date line at all.
  expect(screen.queryByText(/^Hatched/)).toBeTruthy();
});

test("a failed assistant list offers the retry, which re-arms the hook", () => {
  choicesState.current = { status: "error" };
  renderProfile();
  const retry = screen.getByRole("button", { name: "Try again" });
  retry.click();
  expect(setState).toHaveBeenCalled();
});

test("an unauthenticated visitor gets the sign-in CTA", async () => {
  authState.current = { ...authState.current, isAuthenticated: false };
  renderProfile();
  const signIn = screen.getByRole("button", { name: "Sign in" });
  signIn.click();
  await waitFor(() => expect(startAuthFlow).toHaveBeenCalled());
});
