/**
 * Route handler for serving synthesized TTS audio.
 *
 * GET /v1/audio/:audioId — retrieve a previously stored audio segment.
 *
 * This endpoint is unauthenticated because Twilio fetches audio URLs
 * directly; the audioId itself is an unguessable UUID that acts as a
 * capability token.
 */

import { getAudio } from "../../calls/audio-store.js";
import { NotFoundError } from "./errors.js";
import { type RouteDefinition, RouteResponse } from "./types.js";

export const ROUTES: RouteDefinition[] = [
  {
    operationId: "audio_get",
    endpoint: "audio/:audioId",
    method: "GET",
    policy: null,
    isPublic: true,
    summary: "Get audio segment",
    description:
      "Retrieve a previously stored audio segment by ID. " +
      "Unauthenticated — the audioId is an unguessable UUID capability token.",
    tags: ["audio"],
    handler: ({ pathParams }) => {
      const id = pathParams?.audioId;
      const entry = id && getAudio(id);
      if (!entry) {
        throw new NotFoundError("Audio not found");
      }

      const headers = { "Content-Type": entry.contentType };
      if (entry.type === "stream") {
        return new RouteResponse(entry.stream, headers);
      }
      return new RouteResponse(new Uint8Array(entry.buffer), {
        ...headers,
        "Content-Length": String(entry.buffer.length),
      });
    },
  },
];
