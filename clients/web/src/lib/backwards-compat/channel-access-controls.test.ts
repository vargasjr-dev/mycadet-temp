import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { renderHook } from "@testing-library/react";

import { useSupportsChannelAccessControls } from "@/lib/backwards-compat/channel-access-controls";
import { useAssistantIdentityStore } from "@/stores/assistant-identity-store";

function setVersion(version: string | null) {
  useAssistantIdentityStore.getState().setIdentity("test-asst", version);
}

beforeEach(() => {
  useAssistantIdentityStore.getState().clearIdentity();
});

afterEach(() => {
  useAssistantIdentityStore.getState().clearIdentity();
});

describe("useSupportsChannelAccessControls", () => {
  test("false when version is unknown", () => {
    setVersion(null);
    const { result } = renderHook(() => useSupportsChannelAccessControls());
    expect(result.current).toBe(false);
  });

  test("false on 0.10.12 - the routes exist but the two-level contract does not (guards the off-by-one)", () => {
    setVersion("0.10.12");
    const { result } = renderHook(() => useSupportsChannelAccessControls());
    expect(result.current).toBe(false);
  });

  test("true on 0.11.0+, the first release carrying the two-level contract", () => {
    setVersion("0.11.0");
    const { result } = renderHook(() => useSupportsChannelAccessControls());
    expect(result.current).toBe(true);
  });

  test("true for RC builds of the cutover release", () => {
    setVersion("0.11.0-rc.1");
    const { result } = renderHook(() => useSupportsChannelAccessControls());
    expect(result.current).toBe(true);
  });
});
