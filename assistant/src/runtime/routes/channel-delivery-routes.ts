/**
 * Channel delivery routes: delivery ack, dead letters, reply delivery,
 * and post-decision delivery scheduling.
 */
import {
  acknowledgeDelivery,
  getDeadLetterEvents,
  replayDeadLetters,
} from "../../persistence/delivery-status.js";
import { BadRequestError, NotFoundError } from "./errors.js";
import type { RouteHandlerArgs } from "./types.js";

// ---------------------------------------------------------------------------
// Dead letter management
// ---------------------------------------------------------------------------

export function handleListDeadLetters() {
  const events = getDeadLetterEvents();
  return { events };
}

export function handleReplayDeadLetters({ body = {} }: RouteHandlerArgs) {
  const { eventIds } = body;

  if (
    !Array.isArray(eventIds) ||
    eventIds.length === 0 ||
    !eventIds.every((id): id is string => typeof id === "string")
  ) {
    throw new BadRequestError("eventIds array is required");
  }

  const { conversationId } = body;
  if (
    conversationId !== undefined &&
    (typeof conversationId !== "string" ||
      !conversationId.trim() ||
      eventIds.length !== 1)
  ) {
    throw new BadRequestError(
      "A conversation retry requires a conversation ID and one event ID",
    );
  }
  const replayed = replayDeadLetters(eventIds, conversationId);
  return { replayed };
}

// ---------------------------------------------------------------------------
// Delivery acknowledgement
// ---------------------------------------------------------------------------

export function handleChannelDeliveryAck({ body = {} }: RouteHandlerArgs) {
  const { sourceChannel, conversationExternalId, externalMessageId } = body;

  if (!sourceChannel || typeof sourceChannel !== "string") {
    throw new BadRequestError("sourceChannel is required");
  }
  if (!conversationExternalId || typeof conversationExternalId !== "string") {
    throw new BadRequestError("conversationExternalId is required");
  }
  if (!externalMessageId || typeof externalMessageId !== "string") {
    throw new BadRequestError("externalMessageId is required");
  }

  const acked = acknowledgeDelivery(
    sourceChannel,
    conversationExternalId,
    externalMessageId,
  );

  if (!acked) {
    throw new NotFoundError("Inbound event not found");
  }

  return null;
}

// ---------------------------------------------------------------------------
// Reply delivery via callback
// ---------------------------------------------------------------------------
