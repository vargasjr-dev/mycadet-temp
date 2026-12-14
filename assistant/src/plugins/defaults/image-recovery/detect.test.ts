import { describe, expect, test } from "bun:test";

import {
  isImageUnprocessableError,
  isRecoverableImageError,
} from "./detect.js";

describe("corrupt-image detection", () => {
  test("the observed provider wordings classify as recoverable image errors", () => {
    expect(isImageUnprocessableError("Invalid image or video input")).toBe(
      true,
    );
    expect(isImageUnprocessableError("Native multimodal prefill failed")).toBe(
      true,
    );
    // Full request-wrapped shapes keep the wording inside.
    expect(
      isRecoverableImageError(
        "The AI provider rejected the request (HTTP 400): Native multimodal prefill failed [code=400; type=invalid_request_error]",
      ),
    ).toBe(true);
  });

  test("unrelated provider errors do not classify as image errors", () => {
    expect(isImageUnprocessableError("Internal server error")).toBe(false);
    expect(isRecoverableImageError("rate limit exceeded")).toBe(false);
  });
});
