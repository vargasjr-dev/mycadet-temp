import { resolvePostError } from "@/domains/chat/utils/send-message-utils";

import { fixedT } from "@/i18n";

const t = fixedT("chat");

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
      title: t("sendFailure.unreachableTitle"),
      message: t("sendFailure.unreachableMessage"),
    };
  }
  if (status === 503) {
    return {
      title: t("sendFailure.unavailableTitle"),
      message: t("sendFailure.unavailableMessage"),
    };
  }
  if (status === 500) {
    return {
      title: t("sendFailure.internalErrorTitle"),
      message: t("sendFailure.withHttpStatus", {
        message: t("sendFailure.internalErrorMessage"),
        status,
      }),
    };
  }
  if (status === 504) {
    return {
      title: t("sendFailure.timeoutTitle"),
      message: t("sendFailure.withHttpStatus", {
        message: t("sendFailure.timeoutMessage"),
        status,
      }),
    };
  }
  return {
    title: t("sendFailure.blockedTitle"),
    message: resolvePostError(code, detail, t("sendFailure.fallbackMessage")),
  };
}
