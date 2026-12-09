import { resolvePostError } from "@/domains/chat/utils/send-message-utils";

export interface SendFailureClassification {
  title: string;
  message: string;
}

export function classifySendFailure(
  status: number | null | undefined,
  code: string | null | undefined,
  detail: string | undefined,
): SendFailureClassification {
  if (status === 502) {
    // The unreachable-assistant framing Vargas asked for: just say it —
    // no "check that it's awake" instructions on top.
    return {
      title: "Failed to reach your assistant",
      message: "Failed to reach your assistant.",
    };
  }
  if (status === 503) {
    return {
      title: "Assistant unavailable",
      message:
        "Your assistant is starting up or temporarily busy. Try again in a moment.",
    };
  }
  if (status === 500) {
    return {
      title: "Unexpected assistant error",
      message:
        "The send request returned an internal error (HTTP 500). Check the conversation before sending again.",
    };
  }
  if (status === 504) {
    return {
      title: "Message confirmation timed out",
      message:
        "The send request timed out (HTTP 504). Your message may still have gone through. Check the conversation before sending again.",
    };
  }
  return {
    title: "Message blocked",
    message: resolvePostError(
      code,
      detail,
      "Something went wrong. Please try again.",
    ),
  };
}
