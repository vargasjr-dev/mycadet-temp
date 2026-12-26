/**
 * Internal Twilio webhook forwarding routes (gateway → runtime).
 *
 * These routes accept pre-parsed webhook payloads from the gateway
 * and delegate to the core voice webhook logic in twilio-routes.ts.
 */

import {
  handleInternalStatusCallback,
  handleInternalVoiceWebhook,
} from "../../calls/twilio-routes.js";
import { GATEWAY_PRINCIPALS } from "../auth/route-policy.js";
import type { RouteDefinition } from "./types.js";

// The gateway owns signature validation. Direct callbacks to the Assistant
// are retired, including the old unversioned gateway paths.
const gone = "Direct webhook access disabled. Use the gateway.";
export const GONE_ROUTES = new Map([
  ["POST /webhooks/twilio/voice", gone],
  ["POST /webhooks/twilio/status", gone],
  ["POST /v1/calls/twilio/voice-webhook", gone],
  ["POST /v1/calls/twilio/status", gone],
]);

export const ROUTES: RouteDefinition[] = [
  {
    operationId: "internal_twilio_voice_webhook",
    endpoint: "internal/twilio/voice-webhook",
    method: "POST",
    policy: {
      requiredScopes: ["internal.write"],
      allowedPrincipalTypes: GATEWAY_PRINCIPALS,
    },
    summary: "Internal Twilio voice webhook",
    description:
      "Gateway-to-runtime forwarding for Twilio voice webhook. Accepts pre-parsed form params as JSON.",
    tags: ["internal"],
    handler: handleInternalVoiceWebhook,
  },
  {
    operationId: "internal_twilio_status",
    endpoint: "internal/twilio/status",
    method: "POST",
    policy: {
      requiredScopes: ["internal.write"],
      allowedPrincipalTypes: GATEWAY_PRINCIPALS,
    },
    summary: "Internal Twilio status callback",
    description:
      "Gateway-to-runtime forwarding for Twilio call status updates. Accepts pre-parsed form params as JSON.",
    tags: ["internal"],
    handler: handleInternalStatusCallback,
  },
];
