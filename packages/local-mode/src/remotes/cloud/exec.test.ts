import { describe, expect, test } from "bun:test";

import { buildExecCommand, promptAtEnd } from "./exec.js";

describe("buildExecCommand — what exec writes once the shell is ready", () => {
  const START = "__CADET_EXEC_START_QA__";
  const END = "__CADET_EXEC_END_QA__";

  test("terminates with a newline — the cloud shell has no tty to map \\r", () => {
    const cmd = buildExecCommand(START, "'echo' 'hi'", END, "__CADET_EXIT_");
    expect(cmd.endsWith("\n")).toBe(true);
    expect(cmd.includes("\r")).toBe(false);
  });

  test("wraps the command in the sentinels and captures the exit code", () => {
    const cmd = buildExecCommand(START, "'echo' 'hi'", END, "__CADET_EXIT_");
    expect(cmd.startsWith(`echo '${START}';`)).toBe(true);
    expect(cmd).toContain(`'echo' 'hi'; __ec=$?;`);
    expect(cmd).toContain(`echo '__CADET_EXIT_'$__ec; exit $__ec\n`);
  });
});

describe("promptAtEnd — the shell-ready signal for exec", () => {
  test("the real gcloud IAP banner sequence does NOT trigger (URL anchor)", () => {
    // The exact event stream that fired the old includes("$|#|%") check —
    // the command was written into the tunnel's setup window and swallowed.
    const banner =
      "Using private SSH key [/tmp/.ssh/google_compute_engine] to log in.\n" +
      "WARNING: \n\nTo increase the performance of the tunnel, consider installing NumPy. For instructions,\n" +
      "please see https://cloud.google.com/iap/docs/using-tcp-forwarding#increasing_the_tcp_upload_bandwidth\n\n";
    expect(promptAtEnd(banner)).toBe(false);
  });

  test("the same banner followed by the busybox prompt DOES trigger", () => {
    const banner =
      "Warning: Permanently added '172.16.0.15' (ED25519) to the list of known hosts.\r\n" +
      "sh: 0: can't access tty; job control turned off\r\n\r\n# ";
    expect(promptAtEnd(banner)).toBe(true);
  });

  test("a bare $ prompt triggers", () => {
    expect(promptAtEnd("/app \n$ ")).toBe(true);
  });

  test("a prompt with trailing CRLF triggers", () => {
    expect(promptAtEnd("ready\r\n% \r\n")).toBe(true);
  });

  test("a prompt char mid-text does not trigger", () => {
    expect(promptAtEnd("see https://x.example#anchor\n\n")).toBe(false);
    expect(promptAtEnd("cost: 5$\nmore output\n")).toBe(false);
  });

  test("empty output does not trigger", () => {
    expect(promptAtEnd("")).toBe(false);
  });
});
