import { beforeEach, describe, expect, test } from "bun:test";

import type { ApprovalUIMetadata } from "@mycadet/gateway-client";
import { z } from "zod";

import { useAttachments } from "../../../__tests__/helpers/attachments.js";
import { useMemorySecureKeys } from "../../../__tests__/helpers/secure-keys.js";
import { useWorkspaceDatabase } from "../../../__tests__/helpers/workspace-database.js";
import { mockHttp } from "../../../__tests__/requests-mock.js";
import type { ConversationMessageAttachment } from "../../../api/responses/conversation-message.js";
import { credentialKey } from "../../../security/credential-key.js";
import type { CallbackContext } from "../channel-transport.js";

useWorkspaceDatabase();
beforeEach(() => {
  useMemorySecureKeys({
    [credentialKey("whatsapp", "phone_number_id")]: "test-id",
    [credentialKey("whatsapp", "access_token")]: "test-token",
  });
  const http = mockHttp();
  http.on("/test-id/media", ({ body }) => {
    if (!(body instanceof FormData)) {
      throw new Error("Expected multipart upload");
    }
    const blob = body.get("file");
    if (!(blob instanceof File)) {
      throw new Error("Expected file");
    }
    uploads.push({
      blob,
      filename: blob.name,
      mimeType: String(body.get("type")),
    });
    if (rejectUploadOf.has(blob.name)) {
      return Response.json(
        { error: { message: "invalid file" } },
        { status: 400 },
      );
    }
    return Response.json({ id: "media-" + uploads.length });
  });
  http.on("/test-id/messages", ({ body }) => {
    const message = z
      .looseObject({ type: z.string(), to: z.string() })
      .parse(body);
    const data = message[message.type];
    if (message.type === "text") {
      sent.push({
        kind: "text",
        body: z.object({ body: z.string() }).parse(data).body,
      });
    } else if (message.type === "interactive") {
      sent.push({
        kind: "interactive",
        body: z.object({ body: z.object({ text: z.string() }) }).parse(data)
          .body.text,
      });
    } else {
      const { id, filename } = z
        .object({ id: z.string(), filename: z.string().optional() })
        .parse(data);
      mediaMessages.push({
        to: message.to,
        mediaType: message.type,
        mediaId: id,
        filename,
      });
    }
    return Response.json(apiResult());
  });
});
const { storeHolds, watchReads } = useAttachments();

// The Cloud API answers every accepted send with the id it assigned. The stubs
// hand back a fresh id per call so the tests can tell which post each id
// belongs to; a stub returning no id stands in for an unexpected response.
let nextId = 1;
let respondWithoutIds = false;
const sent: Array<{ kind: "text" | "interactive"; body: string }> = [];
// Each media upload and each media message the attachment sender posted.
const uploads: Array<{ blob: Blob; filename: string; mimeType: string }> = [];
const mediaMessages: Array<{
  to: string;
  mediaType: string;
  mediaId: string;
  filename?: string;
}> = [];
// Filenames whose upload the stubbed Cloud API rejects.
const rejectUploadOf = new Set<string>();

function apiResult() {
  if (respondWithoutIds) {
    return { messaging_product: "whatsapp", contacts: [], messages: [] };
  }
  return {
    messaging_product: "whatsapp",
    contacts: [],
    messages: [{ id: `wamid.${nextId++}` }],
  };
}

const { sendWhatsAppAttachments, sendWhatsAppReply } =
  await import("./send.js");
const { whatsappTransport } = await import("./transport.js");

const approval: ApprovalUIMetadata = {
  requestId: "req-1",
  plainTextFallback: "Approve?",
  actions: [
    { id: "approve", label: "Approve" },
    { id: "deny", label: "Deny" },
  ],
};

beforeEach(() => {
  nextId = 1;
  respondWithoutIds = false;
  sent.length = 0;
  uploads.length = 0;
  mediaMessages.length = 0;
  rejectUploadOf.clear();
});

describe("sendWhatsAppReply acknowledged ids", () => {
  test("a short text is one post with one id", async () => {
    const result = await sendWhatsAppReply("12125550100", "hello");

    expect(sent).toHaveLength(1);
    expect(result).toEqual({
      lastMessageId: "wamid.1",
      messageIds: ["wamid.1"],
    });
  });

  test("a split text acknowledges every chunk in send order", async () => {
    const result = await sendWhatsAppReply("12125550100", "x".repeat(9000));

    expect(sent).toHaveLength(3);
    expect(result).toEqual({
      lastMessageId: "wamid.3",
      messageIds: ["wamid.1", "wamid.2", "wamid.3"],
    });
  });

  test("an approval that fits one interactive message is one id", async () => {
    const result = await sendWhatsAppReply("12125550100", "Approve?", approval);

    expect(sent.map((s) => s.kind)).toEqual(["interactive"]);
    expect(result).toEqual({
      lastMessageId: "wamid.1",
      messageIds: ["wamid.1"],
    });
  });

  test("a long approval acknowledges its text chunks and the button message", async () => {
    const result = await sendWhatsAppReply(
      "12125550100",
      "y".repeat(6096),
      approval,
    );

    // A 4096-char chunk, then a 2000-char last chunk that is over the
    // interactive body limit, so the buttons ride a third, separate message.
    expect(sent.map((s) => s.kind)).toEqual(["text", "text", "interactive"]);
    expect(result).toEqual({
      lastMessageId: "wamid.3",
      messageIds: ["wamid.1", "wamid.2", "wamid.3"],
    });
  });

  test("a response without an id acknowledges nothing rather than inventing one", async () => {
    respondWithoutIds = true;
    const result = await sendWhatsAppReply("12125550100", "hello");

    expect(result).toEqual({ messageIds: [] });
  });
});

describe("whatsappTransport.deliver", () => {
  const ctx: CallbackContext = { callbackUrl: "/deliver/whatsapp", params: {} };

  test("acknowledges every message the text became", async () => {
    const result = await whatsappTransport.deliver(ctx, {
      chatId: "12125550100",
      text: "x".repeat(5000),
    });

    expect(result).toEqual({ ok: true, messageIds: ["wamid.1", "wamid.2"] });
  });

  test("acknowledges nothing when there was no text", async () => {
    const result = await whatsappTransport.deliver(ctx, {
      chatId: "12125550100",
    });

    expect(sent).toHaveLength(0);
    expect(result).toEqual({ ok: true, messageIds: [] });
  });
});

describe("sendWhatsAppAttachments", () => {
  // The sender's own cap on an outbound attachment.
  const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
  const TO = "12125550100";

  function attachment(
    id: string,
    filename: string,
    mimeType: string,
    sizeBytes = 3,
  ): ConversationMessageAttachment {
    return { id, filename, mimeType, sizeBytes, kind: "file" };
  }

  const notices = () =>
    sent.filter((s) => s.kind === "text").map((s) => s.body);

  test("uploads the stored bytes and posts them as the matching media type", async () => {
    storeHolds({
      "att-1": Buffer.from("jpg"),
      "att-2": Buffer.from("mp4"),
      "att-3": Buffer.from("pdf"),
    });

    const result = await sendWhatsAppAttachments(TO, [
      attachment("att-1", "photo.jpg", "image/jpeg"),
      attachment("att-2", "clip.mp4", "video/mp4"),
      attachment("att-3", "report.pdf", "application/pdf"),
    ]);

    expect(uploads.map((u) => [u.filename, u.mimeType, u.blob.type])).toEqual([
      ["photo.jpg", "image/jpeg", "image/jpeg"],
      ["clip.mp4", "video/mp4", "video/mp4"],
      ["report.pdf", "application/pdf", "application/pdf"],
    ]);
    expect(await uploads[0]?.blob.text()).toBe("jpg");
    // Each message references the id its own upload returned.
    expect(mediaMessages).toEqual([
      { to: TO, mediaType: "image", mediaId: "media-1" },
      { to: TO, mediaType: "video", mediaId: "media-2" },
      {
        to: TO,
        mediaType: "document",
        mediaId: "media-3",
        filename: "report.pdf",
      },
    ]);
    expect(notices()).toEqual([]);
    expect(result).toEqual({
      allFailed: false,
      failureCount: 0,
      totalCount: 3,
    });
  });

  test("skips an attachment whose declared size is over the cap without reading it", async () => {
    storeHolds({ "att-1": Buffer.from("mp4") });

    const readCount = watchReads("att-1");
    const result = await sendWhatsAppAttachments(TO, [
      attachment("att-1", "huge.mp4", "video/mp4", MAX_ATTACHMENT_BYTES + 1),
    ]);

    expect(readCount()).toBe(0);
    expect(uploads).toHaveLength(0);
    expect(notices()).toEqual([
      "1 attachment(s) could not be delivered: huge.mp4",
    ]);
    expect(result).toEqual({ allFailed: true, failureCount: 1, totalCount: 1 });
  });

  test("skips an attachment whose stored bytes are over the cap", async () => {
    // The declared size understates what the store actually holds.
    storeHolds({ "att-1": Buffer.alloc(MAX_ATTACHMENT_BYTES + 1) });

    const result = await sendWhatsAppAttachments(TO, [
      attachment("att-1", "long.mp4", "video/mp4"),
    ]);

    expect(uploads).toHaveLength(0);
    expect(notices()).toEqual([
      "1 attachment(s) could not be delivered: long.mp4",
    ]);
    expect(result).toEqual({ allFailed: true, failureCount: 1, totalCount: 1 });
  });

  test("reports an attachment the store has no content for", async () => {
    storeHolds({ "att-1": null });
    const readCount = watchReads("att-1");
    const result = await sendWhatsAppAttachments(TO, [
      attachment("att-1", "missing.txt", "text/plain"),
    ]);

    expect(readCount()).toBe(1);
    expect(uploads).toHaveLength(0);
    expect(notices()).toEqual([
      "1 attachment(s) could not be delivered: missing.txt",
    ]);
    expect(result).toEqual({ allFailed: true, failureCount: 1, totalCount: 1 });
  });

  test("keeps sending after one upload fails and names only the failure", async () => {
    storeHolds({
      "att-1": Buffer.from("a"),
      "att-2": Buffer.from("b"),
      "att-3": Buffer.from("c"),
    });
    rejectUploadOf.add("b.txt");

    const result = await sendWhatsAppAttachments(TO, [
      attachment("att-1", "a.txt", "text/plain"),
      attachment("att-2", "b.txt", "text/plain"),
      attachment("att-3", "c.txt", "text/plain"),
    ]);

    expect(mediaMessages.map((m) => m.filename)).toEqual(["a.txt", "c.txt"]);
    expect(notices()).toEqual([
      "1 attachment(s) could not be delivered: b.txt",
    ]);
    expect(result).toEqual({
      allFailed: false,
      failureCount: 1,
      totalCount: 3,
    });
  });
});
