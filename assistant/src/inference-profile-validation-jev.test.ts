import { beforeEach, describe, expect, test } from "bun:test";

import { setConfig } from "./__tests__/helpers/set-config.js";
import { validateInferenceProfileKey } from "./config/inference-profile-validation.js";

describe("validateInferenceProfileKey and the cloud Jev profile", () => {
  beforeEach(() => {
    setConfig("llm", { profiles: {} });
  });

  test("a schedule or subagent turn cannot run on the verdict model", () => {
    expect(validateInferenceProfileKey("balanced")).toBeNull();
    expect(validateInferenceProfileKey("jev-managed")).toContain(
      "is not defined in llm.profiles",
    );
  });
});
