#!/usr/bin/env bun

/**
 * HTTP client for the daemon's document routes.
 *
 * The daemon's HTTP port is host-only — loopback-bound, reachable only from
 * processes inside the host trust boundary (the same posture that lets the
 * daemon accept gateway-forwarded identity headers without verifying tokens).
 * The scripts run inside that boundary, so they present the forwarded-identity
 * headers directly: a `local` principal scoped to the calling conversation,
 * which is the same identity the desktop's own local sessions use.
 *
 * In cloud-managed deployments (auth disabled), headerless requests get the
 * dev-bypass context, so the same headers remain valid there.
 */

import { asRecord } from "./common.js";

const RUNTIME_PORT = process.env.RUNTIME_HTTP_PORT || "7821";
const BASE_URL = `http://127.0.0.1:${RUNTIME_PORT}`;

export class DaemonError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function errorMessage(text: string, parsed: unknown, status: number): string {
  const body = asRecord(parsed);
  const error = body == null ? null : asRecord(body.error);
  if (error != null && typeof error.message === "string") {
    return error.message;
  }
  return text || `HTTP ${status}`;
}

/** Issue a JSON request against the daemon's document routes. */
export async function daemonRequest(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
): Promise<unknown> {
  const conversationId = process.env.__CONVERSATION_ID ?? "";
  const response = await fetch(`${BASE_URL}/v1/${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "x-cadet-subject": `local:self:${conversationId}`,
      "x-cadet-principal-type": "local",
      "x-cadet-scope-profile": "local_v1",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  const parsed: unknown = text === "" ? null : JSON.parse(text);
  if (!response.ok) {
    throw new DaemonError(
      response.status,
      errorMessage(text, parsed, response.status),
    );
  }
  return parsed;
}
