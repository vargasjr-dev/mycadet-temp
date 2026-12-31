import { z } from "zod";

import type { GuardianTokenData } from "../guardian-contract";
import type { LockfileAssistant } from "../lockfile-contract";
import { pairDocker } from "../remotes/docker/pair";
import { pairLocal } from "../remotes/local/pair";

/**
 * The pair operation: obtain a device-bound credential from an assistant's
 * gateway. Like every operation it is a remote -> method router — the LEG
 * owns the transport that proves presence (the gateway's own CLI run on the
 * host for local, docker exec for docker), and unsupported remotes refuse
 * the same way. The structured failure comes back for the caller to render;
 * the guardian lease is its consumer.
 */
export type PairOperationResult<T = unknown> =
  | { ok: true; response: T }
  | { ok: false; status: number; error: string };

/** The device identity the gateway's pair door accepts. */
export interface PairDeviceIdentity {
  platform: string;
  deviceId: string;
  clientReportedName?: string;
}

/**
 * The gateway CLI prints the pair payload as single-line JSON; its last
 * stdout line is the answer (earlier lines may carry warnings). The CLI
 * itself runs with pino silenced, so the payload line is reliably last. The
 * caller's schema parses that line — a payload that parses as JSON but does
 * not match the expected shape is a failed pair, same as garbage stdout.
 */
export function pairCliStdoutToResult<T>(
  stdout: string,
  schema: z.ZodType<T>,
): PairOperationResult<T> {
  const lastLine = stdout.split("\n").filter(Boolean).pop() ?? "";
  let raw: unknown;
  try {
    raw = JSON.parse(lastLine);
  } catch {
    // The output is the only diagnostic for a failed lease — surface a
    // bounded tail of it (the payload line never parsed, so it is not a
    // live credential; earlier lines may still carry secrets, so keep the
    // tail, not the whole stdout).
    const tail = stdout.trimEnd().slice(-300);
    return {
      ok: false,
      status: 0,
      error: `could not parse the gateway's pair output${
        tail ? ` (stdout tail: ${tail})` : " (stdout was empty)"
      }`,
    };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const tail = stdout.trimEnd().slice(-300);
    return {
      ok: false,
      status: 0,
      error: `the gateway's pair output did not match the expected payload shape (stdout tail: ${tail})`,
    };
  }
  return { ok: true, response: parsed.data };
}

export async function pairDevice(
  entry: LockfileAssistant,
  device: PairDeviceIdentity,
): Promise<PairOperationResult<GuardianTokenData>> {
  let result: PairOperationResult<GuardianTokenData>;
  switch (entry.cloud) {
    case "local":
      result = await pairLocal(entry, device);
      break;
    case "docker":
      result = await pairDocker(entry, device);
      break;
    default:
      result = {
        ok: false,
        status: 400,
        error: `pairing is unsupported for a ${entry.cloud} assistant.`,
      };
      break;
  }

  if (!result.ok) {
    return {
      ok: false,
      status: result.status,
      error: `guardian pair failed (${result.status || "no response"}): ${result.error}`,
    };
  }
  return result;
}
