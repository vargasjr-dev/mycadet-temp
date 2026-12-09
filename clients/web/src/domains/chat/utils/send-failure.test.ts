import { describe, expect, it } from "bun:test";

import { classifySendFailure } from "@/domains/chat/utils/send-failure";

describe("classifySendFailure", () => {
  it("gives 502 the failed-to-reach framing", () => {
    const failure = classifySendFailure(502, undefined, "upstream gone");
    expect(failure.title).toBe("Failed to reach your assistant");
    expect(failure.message).toBe("Failed to reach your assistant.");
  });

  it("gives 503 a temporary/unavailable framing", () => {
    const failure = classifySendFailure(503, undefined, undefined);
    expect(failure.title).toBe("Assistant unavailable");
    expect(failure.message).toMatch(/starting up or temporarily busy/);
  });

  it("shows HTTP 500 as an internal error", () => {
    const failure = classifySendFailure(500, undefined, undefined);
    expect(failure.title).toBe("Unexpected assistant error");
    expect(failure.message).toBe(
      "Something unexpected went wrong when sending a message to your assistant. Reach out to support if the issue continues. (HTTP 500)",
    );
  });

  it("shows HTTP 504 as a timeout with uncertain delivery", () => {
    const failure = classifySendFailure(504, undefined, undefined);
    expect(failure.title).toBe("Message confirmation timed out");
    expect(failure.message).toBe(
      "Sending a message to your assistant timed out. Reach out to support if the issue continues. (HTTP 504)",
    );
  });

  it("keeps the blocked framing for 4xx rejections", () => {
    const failure = classifySendFailure(
      422,
      "secret_blocked",
      "Looks like an API key",
    );
    expect(failure.title).toBe("Message blocked");
    expect(failure.message).toBe("Looks like an API key");
  });

  it("treats a status-less failure as a blocked message", () => {
    const failure = classifySendFailure(undefined, undefined, undefined);
    expect(failure.title).toBe("Message blocked");
  });
});
