import {
  isLoopbackPublicUrl,
  parsePairingAddress,
  REMOTE_WEB_PAIRING_CODE_TTL_MS,
  resolveRemoteWebPairingPlatform,
  tunnelProviderWebsiteName,
  type PairingFailureReason,
  type PublicBaseUrlRejection,
  type RemoteWebPairingChallengeResponse,
  type RemoteWebPairingTokenPendingResponse,
  type RemoteWebPairingTokenRequest,
} from "@mycadet/service-contracts/remote-web-pairing";
import { nanoid } from "nanoid";

import { loopbackSafeFetch } from "./loopback-fetch";

import { isConfidentialRefreshUrl, saveGuardianToken } from "./guardian-token";
import { readLockfile, saveLockfileAssistant } from "./lockfile";

/**
 * The session credentials a pairing exchange yields.
 */
export interface PairedAssistantCredentials {
  gatewayUrl: string;
  token: string;
  deviceId?: string;
  refreshToken?: string;
  refreshTokenExpiresAt?: string | number;
  refreshAfter?: string;
  /**
   * The assistant id the remote disclosed at the exchange, when it named one
   * that is not its "self" placeholder. The entry registers under it, so an
   * import arrives as the assistant it paired with rather than under a
   * locally invented alias.
   */
  remoteAssistantId?: string;
  /**
   * The assistant's own display name, harvested from its identity surface
   * with the fresh credential. Best-effort: absent when the remote predates
   * the surface or the read failed.
   */
  remoteAssistantName?: string;
}

/** Lowercase, collapse non-alphanumerics to single dashes, trim dashes. */
function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Best-effort JWT `exp` (epoch seconds) → epoch ms; null if undecodable. */
function jwtExpiryMs(token: string): number | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(
      Buffer.from(parts[1]!, "base64").toString("utf8"),
    ) as Record<string, unknown>;
    if (typeof payload.exp === "number") return payload.exp * 1000;
  } catch {
    /* fall through */
  }
  return null;
}

export interface PairOptions {
  /** Credentials from a completed pairing exchange. */
  credentials: PairedAssistantCredentials;
  /**
   * Optional local display name. It never mints the entry's id when the
   * remote disclosed one; in the no-disclosure fallback its slug becomes the
   * id, as it always did.
   */
  name?: string;
}

/**
 * Failure statuses: 400 the name slugifies to nothing, 409 the id names an
 * existing non-paired assistant (`assistantId` carries the refused id),
 * 422 the credentials' gatewayUrl is unusable, 500 a write failed.
 */
export type PairResult =
  | {
      ok: true;
      /** The unique local id the pairing was registered under. */
      assistantId: string;
      /** The resolved display name for this pairing. */
      name: string;
      /** True when the exchange yielded no usable refresh credential. */
      accessOnly: boolean;
      /** The exchange's gateway address. */
      gatewayUrl: string;
    }
  | { ok: false; status: number; error: string; assistantId?: string };

/** The refusal half of {@link PairResult}. */
export type PairRefusal = Extract<PairResult, { ok: false }>;

/**
 * How a gateway URL names one assistant: its host plus the deployment path
 * prefix, e.g. `gw.example.com/assistant-1`. The prefix is part of the
 * identity because `normalizePairingBaseUrl` keeps it, so several assistants
 * can sit behind one host and differ only there. The empty string when the URL
 * names no host, which is nothing to key on.
 */
function gatewayLabel(gatewayUrl: string): string {
  const url = new URL(gatewayUrl);
  if (!url.host) {
    return "";
  }
  return `${url.host}${url.pathname.replace(/\/+$/, "")}`;
}

/**
 * The local id a pairing registers under: a `--name` slug, or
 * `paired-<gateway label>`. The {@link gatewayLabel} keys the default because
 * it is what stays the same across re-pairings of one assistant, so a second
 * pairing lands on the existing entry instead of adding another; the device id
 * is minted fresh per attempt and would strand every previous pairing in the
 * lockfile. This derivation is the FALLBACK for a remote that named nothing
 * beyond its "self" placeholder — one that discloses its identity is adopted
 * instead (see {@link adoptRemoteAssistantId}).
 *
 * The label carries the path prefix, so two assistants behind one host get
 * distinct ids. Keying on the host alone would make the second nameless import
 * read as a re-pair of the first and take over its entry and guardian token.
 *
 * The id is a path component for `saveGuardianToken`, so it is always
 * slugified (no `../` traversal) and falls back to a random id when it
 * sanitizes to empty.
 */
function derivePairedAssistantId(name?: string, gatewayUrl?: string): string {
  if (name) {
    return slugify(name);
  }
  let label = "";
  try {
    label = gatewayLabel(gatewayUrl ?? "");
  } catch {
    /* an unparseable URL names no host, so the random id below applies */
  }
  return `paired-${slugify(label) || nanoid()}`;
}

/** Whether `localId` already names a lockfile entry. */
function assistantIdTaken(localId: string): boolean {
  return readLockfile().assistants.some((a) => a.assistantId === localId);
}

/**
 * The remote's disclosed id as a local entry id, or undefined when it names
 * nothing usable. "self" is the gateway's placeholder for a nameless daemon —
 * every such remote carries it, so adopting it would collide across hosts —
 * and the id is slugified whatever it is, since it keys the guardian-token
 * path the same way a derived id does.
 */
function adoptRemoteAssistantId(
  remoteAssistantId: string | undefined,
): string | undefined {
  const raw = remoteAssistantId?.trim();
  if (!raw || raw === "self") {
    return undefined;
  }
  return slugify(raw) || undefined;
}

/**
 * The assistant's own display name, read off its identity surface with the
 * credential the exchange just minted. Best-effort by design: an unreachable
 * surface, a non-2xx, or a nameless body all read as no name, and the import
 * falls back to the disclosed id or the gateway label.
 */
async function fetchRemoteAssistantName(
  gatewayUrl: string,
  accessToken: string,
): Promise<string | undefined> {
  try {
    const identityUrl = new URL(
      "v1/identity",
      gatewayUrl.endsWith("/") ? gatewayUrl : `${gatewayUrl}/`,
    );
    const response = await loopbackSafeFetch(identityUrl.href, {
      headers: [["accept", "application/json"], ["authorization", `Bearer ${accessToken}`]],
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) {
      return undefined;
    }
    const body = (await response.json()) as { name?: unknown };
    const name = body.name;
    return typeof name === "string" && name.trim() ? name.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Why `localId` may not be registered, or null when it is free. An id that
 * slugifies to nothing is unusable, and an id already held by an assistant is
 * refused rather than clobbered: overwriting would drop that assistant's
 * resources/runtime metadata.
 */
function refusePairedAssistantId(
  localId: string,
  taken: boolean,
): PairRefusal | null {
  if (!localId) {
    return {
      ok: false,
      status: 400,
      error: "Name must contain at least one alphanumeric character",
    };
  }
  if (taken) {
    return {
      ok: false,
      status: 409,
      error: `An assistant named '${localId}' already exists`,
      assistantId: localId,
    };
  }
  return null;
}

/**
 * Pair an assistant: validate the pairing credentials and persist its
 * guardian token. Pairing does NOT touch the lockfile and does NOT define a
 * lockfile entry — imports create entries; pairs pair with a defined one —
 * so the importing caller defines and saves the entry from the returned
 * identity facts.
 *
 * The entry registers under the id the remote disclosed for itself when it
 * named one: an import arrives as the assistant it paired with, and
 * re-importing that assistant updates its entry instead of minting a second
 * one. A remote still speaking only its "self" placeholder (or predating the
 * disclosure) falls back to a locally derived id — slugified from the name
 * the caller gave, else `paired-<host>` — which is refused when taken, since
 * a locally invented id proves nothing about which assistant is behind it.
 *
 * Either way the local id never has to match anything the remote scoping
 * reads: the gateway's runtime proxy strips the `/v1/assistants/<id>/`
 * segment before forwarding, and the token (validated by signature/audience)
 * is what authorizes requests.
 */
export function pairAssistant({ credentials, name }: PairOptions): PairResult {
  let label: string;
  try {
    label = gatewayLabel(credentials.gatewayUrl);
  } catch {
    return {
      ok: false,
      status: 422,
      error: "Pairing gatewayUrl is not an absolute URL",
    };
  }

  // A paired entry is remote by definition (`cadet pair` refuses to advertise
  // loopback URLs), and a loopback gateway address in the lockfile would otherwise
  // read as a local gateway to loopback-port consumers. Refuse it outright so
  // a crafted address cannot point a pairing at this machine's own services.
  if (isLoopbackPublicUrl(credentials.gatewayUrl)) {
    return {
      ok: false,
      status: 422,
      error:
        "A paired assistant needs a non-loopback gateway URL; run `cadet pair` " +
        "with --url pointing at a tunnel or public https address.",
    };
  }

  const adoptedId = adoptRemoteAssistantId(credentials.remoteAssistantId);
  const localId = adoptedId ?? derivePairedAssistantId(name, credentials.gatewayUrl);
  // The fallback id comes from the caller's name, which may slugify to
  // nothing ("!!!") — unusable as a token-path key. A disclosed id is always
  // slug-checked into something non-empty.
  if (!localId) {
    return refusePairedAssistantId(localId, false)!;
  }
  const taken = assistantIdTaken(localId);
  if (taken) {
    if (!adoptedId) {
      return refusePairedAssistantId(localId, true)!;
    }
    // The disclosed id is the assistant's own: a second pairing of the same
    // assistant updates its entry. The one clobber that stays refused is a
    // NON-paired assistant (a local hatch or managed kind) that happens to
    // hold the id — a remote pairing never takes over a locally defined one.
    const existing = readLockfile().assistants.find(
      (a) => a.assistantId === localId,
    );
    if (existing && existing.cloud !== "custom") {
      return refusePairedAssistantId(localId, true)!;
    }
  }

  const displayName =
    name ??
    credentials.remoteAssistantName ??
    adoptedId ??
    `paired (${label})`;

  // The token is pairing's to write (a config-dir credential, not a lockfile
  // entry). It is written before any registration the caller performs: a
  // token without an entry is inert and overwritten by the next import.
  const now = Date.now();
  try {
    saveGuardianToken(localId, {
      guardianPrincipalId: "imported",
      accessToken: credentials.token,
      accessTokenExpiresAt:
        jwtExpiryMs(credentials.token) ?? now + 24 * 60 * 60 * 1000,
      refreshToken: credentials.refreshToken ?? "",
      refreshTokenExpiresAt: credentials.refreshTokenExpiresAt ?? 0,
      refreshAfter: credentials.refreshAfter ?? "",
      deviceId: credentials.deviceId ?? "",
      leasedAt: new Date(now).toISOString(),
    });
  } catch (err) {
    return {
      ok: false,
      status: 500,
      error: `Failed to write the guardian token: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }

  return {
    ok: true,
    assistantId: localId,
    // The resolved display name, so the importing caller registers the entry
    // under the exact identity the token was saved under.
    name: displayName,
    // A refresh token is only usable over a confidential channel; with
    // loopback refused above, a plaintext http gateway can never renew, so it
    // is reported access-only and gets the expiry warning.
    accessOnly:
      !credentials.refreshToken ||
      !isConfidentialRefreshUrl(credentials.gatewayUrl),
    // The exchange's gateway address. Pairing defines no lockfile entry —
    // imports create entries; pairs pair with a defined one.
    gatewayUrl: credentials.gatewayUrl,
  };
}

/**
 * The import's registration step, shared by the CLI command and the serving
 * host's pairing route: define the lockfile entry from the exchange's
 * identity facts, in the canonical custom encoding every reader derives
 * from. Pairing itself never defines an entry — imports create entries;
 * pairs pair with a defined one — so the importing caller saves it, and
 * both of its drivers go through this one encoding.
 */
export function registerImportedPairing(result: {
  assistantId: string;
  name: string;
  gatewayUrl: string;
}): { ok: true } | { ok: false; status: number; error: string } {
  try {
    const gateway = new URL(result.gatewayUrl);
    saveLockfileAssistant({
      assistantId: result.assistantId,
      name: result.name,
      cloud: "custom",
      ipAddress: gateway.hostname,
      port: Number(gateway.port) || (gateway.protocol === "https:" ? 443 : 80),
    });
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      status: 500,
      error: `Failed to register the pairing: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
}

// ── Host-side pairing sessions ──────────────────────────────────────────────
//
// A pairing address is either a full pairing link (it carries an approved
// device code) or a bare assistant URL (this machine mints its own challenge
// and the user approves the printed code on the host). Both end at one
// `POST /v1/remote-web/pairing-token` exchange whose credentials go straight
// to `pairAssistant`.
//
// The device code, the generated device id, and the minted tokens never leave
// this process: callers hold an opaque handle and see only the approval code
// they are meant to display.

/**
 * Bounds what an untrusted pairing request can make a host buffer and parse.
 * A pairing link is a URL, so anything approaching this is not one.
 */
const MAX_PAIRING_ADDRESS_LENGTH = 2 * 1024;

/** Poll cadence used until the gateway names its own. */
const DEFAULT_PAIRING_POLL_INTERVAL_SECONDS = 5;

/**
 * Caps the cadence the assistant at a pasted address may set. That address is
 * untrusted and callers turn the cadence straight into a wait, so an absurd
 * interval parks the attempt forever, and one past `2**31-1` ms overflows a
 * `setTimeout` into a tight loop against that host. The gateway's own cadence
 * is 5s, so this is generous.
 */
const MAX_PAIRING_POLL_INTERVAL_SECONDS = 60;

/**
 * Floors that same cadence. Without one, an assistant naming `1e-9` has the
 * caller poll it as fast as the round trip allows for the code's whole
 * ten-minute TTL, which is a tight loop against that host and this machine
 * alike. The gateway's own cadence is 5s, so a floor a fifth of that slows no
 * legitimate deployment.
 */
const MIN_PAIRING_POLL_INTERVAL_SECONDS = 1;

/** Caps how long a single pairing request may occupy the caller. */
const PAIRING_REQUEST_TIMEOUT_MS = 15_000;

/**
 * Caps how many bytes of a pairing reply a host will buffer. Every pairing
 * response is a small fixed-shape payload, so a body approaching this is not
 * one and is refused rather than parsed.
 */
const MAX_PAIRING_RESPONSE_BYTES = 64 * 1024;

const PAIRING_CHALLENGE_PATH = "/v1/remote-web/pairing-challenge";
const PAIRING_TOKEN_PATH = "/v1/remote-web/pairing-token";

/**
 * What a pairing attempt failed on. Defined by
 * `@mycadet/service-contracts/remote-web-pairing`, which also owns the
 * retryable classification every pairing surface reads.
 */
export type { PairingFailureReason };

export interface PairingFailure {
  ok: false;
  reason: PairingFailureReason;
  /** Ready to display. */
  error: string;
  /** HTTP status for the loopback hosts that expose this over a route. */
  status: number;
  /** Why the address was refused; set only for `invalid-address`. */
  rejection?: PublicBaseUrlRejection;
}

export interface PairingStarted {
  ok: true;
  /** Opaque key for {@link pairingPoll} and {@link pairingCancel}. */
  handle: string;
  /**
   * The approval code to display, or null when the address already carried an
   * approved device code and the first poll imports outright.
   */
  userCode: string | null;
  /** ISO-8601 instant the attempt expires. */
  expiresAt: string;
  /** Seconds to wait between {@link pairingPoll} calls. */
  intervalSeconds: number;
}

export type PairingStartResult = PairingStarted | PairingFailure;

export type PairingPollResult =
  | {
      ok: true;
      status: "pending";
      /** ISO-8601 instant the attempt expires. */
      expiresAt: string;
      /** Seconds to wait before polling again. */
      intervalSeconds: number;
    }
  | {
      ok: true;
      status: "imported";
      /** The unique local id the pairing was registered under. */
      assistantId: string;
      /** The resolved display name for this pairing. */
      name: string;
      /** True when the exchange yielded no usable refresh credential. */
      accessOnly: boolean;
      /** The exchange's gateway address. */
      gatewayUrl: string;
    }
  | PairingFailure;

interface PendingPairing {
  publicBaseUrl: string;
  deviceCode: string;
  deviceId: string;
  expiresAtMs: number;
  intervalSeconds: number;
  /**
   * Aborted when the session leaves {@link pendingPairings}: it stops the
   * exchange in flight and marks the session as one no caller is waiting on.
   * {@link pairingPoll} reads this signal rather than the map so a dead
   * session is distinguishable from a map lookup that simply raced.
   */
  abort: AbortController;
}

/**
 * Live pairing sessions by handle.
 *
 * The rule for leaving this map: a session that is removed is aborted on the
 * way out, so an exchange still in flight for it can never persist. That holds
 * for a cancel, an expiry sweep, and a code the gateway reports dead. The one
 * exception is the delete that follows an approved 200, whose exchange has
 * already succeeded and is being persisted by the very call that removes it.
 */
const pendingPairings = new Map<string, PendingPairing>();

/**
 * Drop sessions past their challenge's TTL so the map can't grow unbounded.
 * Each eviction aborts, so an exchange that left while its session was live
 * cannot persist credentials once the session is gone.
 */
function sweepExpiredPairings(): void {
  const now = Date.now();
  for (const [handle, session] of pendingPairings) {
    if (now >= session.expiresAtMs) {
      pendingPairings.delete(handle);
      session.abort.abort();
    }
  }
}

function addressRejectionMessage(
  reason: PublicBaseUrlRejection,
  address: string,
): string {
  switch (reason) {
    case "loopback":
      return "That address points back at this machine. Use the assistant's public https address.";
    case "private-address":
      return "That address points at a private network address. Pairing needs the assistant's public address.";
    case "non-https":
      return "A pairing address must use https.";
    case "service-website":
      return `That is ${
        tunnelProviderWebsiteName(address) ?? "the tunnel provider"
      }'s own website, not your assistant's address.`;
    default:
      return "That is not a valid address. Paste the assistant's https URL or a pairing link.";
  }
}

function invalidAddress(
  error: string,
  rejection?: PublicBaseUrlRejection,
): PairingFailure {
  return {
    ok: false,
    reason: "invalid-address",
    status: 400,
    error,
    rejection,
  };
}

/**
 * No live session behind a handle: never opened, already settled, or
 * cancelled. A cancel that lands mid-exchange answers with this too, since
 * from the caller's side the outcome is the same: the attempt is over and a
 * retry needs a fresh code. Never retryable, so a caller cannot spin against
 * a session it just killed.
 */
function unknownSession(): PairingFailure {
  return {
    ok: false,
    reason: "unknown-session",
    status: 404,
    error: "That pairing attempt is no longer active. Start over.",
  };
}

function expiredCode(): PairingFailure {
  return {
    ok: false,
    reason: "expired",
    status: 410,
    error:
      "The pairing code expired or was denied. Start over to get a new one.",
  };
}

function routeMissing(): PairingFailure {
  return {
    ok: false,
    reason: "route-missing",
    status: 404,
    error:
      "That address does not serve the pairing endpoint. If a proxy fronts the assistant, forward /v1/remote-web/ to it; pairing needs an assistant of 0.10.0 or newer.",
  };
}

function unreachableAssistant(): PairingFailure {
  return {
    ok: false,
    reason: "unreachable",
    status: 503,
    error:
      "Could not reach that assistant. Check the address and that it is online.",
  };
}

function oversizedGatewayReply(): PairingFailure {
  return {
    ok: false,
    reason: "gateway",
    status: 502,
    error: "The assistant's pairing reply was too large to be read.",
  };
}

function unusableGatewayCredentials(): PairingFailure {
  return {
    ok: false,
    reason: "gateway",
    status: 502,
    error:
      "The assistant approved the pairing but returned credentials this device cannot use.",
  };
}

function unusableChallengeReply(): PairingFailure {
  return {
    ok: false,
    reason: "gateway",
    status: 502,
    error:
      "The assistant answered the pairing request with something this device cannot use.",
  };
}

/**
 * A refusal the assistant answered with instead of a reply it completed. The
 * gateway releases the device code on these (a transient failure, or one that
 * needs repair), so the code stays exchangeable and the caller is meant to try
 * the same session again.
 */
function retryableGatewayReply(status: number): PairingFailure {
  return {
    ok: false,
    reason: "gateway-retryable",
    status: 502,
    error: `The assistant could not finish the pairing (HTTP ${status}). Trying again may work.`,
  };
}

type PairingPost =
  | { ok: true; status: number; body: unknown }
  | { ok: false; failure: PairingFailure };

type PairingBody =
  | { ok: true; value: unknown }
  | { ok: false; failure: PairingFailure };

/**
 * The reply body as JSON, read under {@link MAX_PAIRING_RESPONSE_BYTES}. An
 * over-cap body is refused mid-stream (the rest is never buffered) and a body
 * that is absent or not JSON reads as `null`, which every caller already
 * treats as an unusable reply.
 */
async function readPairingBody(response: Response): Promise<PairingBody> {
  const stream = response.body;
  if (!stream) {
    return { ok: true, value: null };
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      bytes += value.byteLength;
      if (bytes > MAX_PAIRING_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        return { ok: false, failure: oversizedGatewayReply() };
      }
      chunks.push(value);
    }
  } catch {
    // A stream that errors or times out mid-body is a transport failure.
    await reader.cancel().catch(() => {});
    return { ok: false, failure: unreachableAssistant() };
  }
  try {
    return {
      ok: true,
      value: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown,
    };
  } catch {
    return { ok: true, value: null };
  }
}

/**
 * One timeout-bounded pairing POST. A network error, a timeout, an over-cap
 * body, and a non-JSON body all resolve rather than throw so every caller
 * stays total.
 *
 * `redirect: "error"` is what keeps the address checks meaningful: a followed
 * 3xx would carry the request to a host `parsePairingAddress` never saw, so a
 * loopback or plaintext target could be reached through a validated public
 * URL. A pairing endpoint has no reason to redirect, and fetch rejects the
 * attempt as a transport failure.
 *
 * `cancelSignal` cuts a request short when its session is cancelled. An abort
 * reads as a transport failure here, so the caller that owns the signal has to
 * report the cancellation itself rather than passing this failure on.
 */
async function postPairingRequest(
  publicBaseUrl: string,
  routePath: string,
  body: unknown,
  cancelSignal?: AbortSignal,
): Promise<PairingPost> {
  const timeout = AbortSignal.timeout(PAIRING_REQUEST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(`${publicBaseUrl}${routePath}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: cancelSignal ? AbortSignal.any([timeout, cancelSignal]) : timeout,
    });
  } catch {
    return { ok: false, failure: unreachableAssistant() };
  }
  const parsed = await readPairingBody(response);
  if (!parsed.ok) {
    return { ok: false, failure: parsed.failure };
  }
  return { ok: true, status: response.status, body: parsed.value };
}

function isChallengeResponse(
  value: unknown,
): value is RemoteWebPairingChallengeResponse {
  const payload = value as Partial<RemoteWebPairingChallengeResponse> | null;
  return (
    typeof payload?.deviceCode === "string" &&
    typeof payload.userCode === "string" &&
    typeof payload.expiresAt === "string"
  );
}

/** The credential fields a usable approved pairing reply carries. */
interface ApprovedCredentials {
  accessToken: string;
  refreshToken?: string;
  refreshTokenExpiresAt?: string | number;
  refreshAfter?: string;
  /** The remote's own id; absent on replies that predate the field. */
  assistantId?: string;
}

/**
 * The credentials of an approved reply, or null when it is not one this device
 * can persist. Every field is checked before anything reaches the guardian
 * token file: an empty `accessToken` or a wrong-typed refresh field would
 * otherwise be written as a credential that reports success now and fails
 * later, at first use or first refresh.
 *
 * ABSENT refresh fields are legitimate. That is the older-gateway path, which
 * mints no device-bound refresh credential, and it imports access-only. A
 * field that is PRESENT with the wrong type is malformed rather than dropped,
 * so a broken reply is reported instead of silently degrading the pairing.
 *
 * The refresh CREDENTIAL is all-or-none. `refreshToken` and its expiry are the
 * device-bound pair, and half of it persists a zero expiry while reporting the
 * pairing as renewable, so the connection claims it can renew and then cannot.
 * `refreshAfter` is not part of that pair: every approved reply carries it,
 * including the browser and older-gateway ones that mint no refresh token.
 */
function approvedCredentials(value: unknown): ApprovedCredentials | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const {
    status,
    accessToken,
    refreshToken,
    refreshTokenExpiresAt,
    refreshAfter,
    assistantId,
  } = value as Record<string, unknown>;
  if (status !== "approved") {
    return null;
  }
  if (typeof accessToken !== "string" || !accessToken) {
    return null;
  }
  // The disclosed id is best-effort identity, not a credential: a wrong-typed
  // or absent field degrades the import to a locally derived id rather than
  // rejecting a pairing the gateway already approved and recorded.
  const disclosedId =
    typeof assistantId === "string" && assistantId.trim()
      ? assistantId
      : undefined;
  if (refreshAfter !== undefined && typeof refreshAfter !== "string") {
    return null;
  }
  if (refreshToken === undefined || refreshToken === "") {
    // No refresh credential: the older-gateway path, imported access-only. A
    // stray expiry without a token would persist as a renewable-looking
    // credential, so it is malformed rather than dropped.
    if (refreshTokenExpiresAt !== undefined) {
      return null;
    }
    return { accessToken, refreshAfter, assistantId: disclosedId };
  }
  if (typeof refreshToken !== "string") {
    return null;
  }
  if (!usableRefreshExpiry(refreshTokenExpiresAt)) {
    return null;
  }
  return {
    accessToken,
    refreshToken,
    refreshTokenExpiresAt,
    refreshAfter,
    assistantId: disclosedId,
  };
}

/**
 * A refresh expiry this device can act on: an ISO instant on the wire, or an
 * epoch-ms number, which PairedAssistantCredentials persists either of rather
 * than dropping one. Zero and negative values are already-expired sentinels.
 */
function usableRefreshExpiry(value: unknown): value is string | number {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0;
  }
  if (typeof value !== "string") {
    return false;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0;
}

/**
 * An ISO instant as epoch ms, or `fallback` when it isn't one. `Date.parse`
 * answers NaN for an unparseable or out-of-range date, so the result is always
 * a real instant; how far out it may sit is the caller's to bound.
 */
function instantMs(value: unknown, fallback: number): number {
  if (typeof value !== "string") {
    return fallback;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * A session deadline the remote named, which may only move EARLIER than
 * `ceilingMs`. A remote that keeps reporting a fresh expiry would otherwise
 * hold a session open indefinitely, on its own TTL rather than the one the
 * pairing code was minted with.
 */
function clampedDeadlineMs(value: unknown, ceilingMs: number): number {
  return Math.min(instantMs(value, ceilingMs), ceilingMs);
}

/**
 * A remote-named cadence in seconds, held between
 * {@link MIN_PAIRING_POLL_INTERVAL_SECONDS} and
 * {@link MAX_PAIRING_POLL_INTERVAL_SECONDS}. Non-finite values fall back:
 * JSON.parse reads `1e400` as Infinity, which a caller turns into a wait that
 * never ends or a timeout that overflows and fires immediately. Both ends
 * matter because callers turn this straight into a wait: the cap stops an
 * assistant from parking the attempt, and the floor stops it from driving a
 * tight poll loop.
 */
function clampedIntervalSeconds(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.min(
    Math.max(value, MIN_PAIRING_POLL_INTERVAL_SECONDS),
    MAX_PAIRING_POLL_INTERVAL_SECONDS,
  );
}

function openPairingSession(
  session: Omit<PendingPairing, "abort">,
  userCode: string | null,
): PairingStarted {
  const handle = nanoid();
  pendingPairings.set(handle, { ...session, abort: new AbortController() });
  return {
    ok: true,
    handle,
    userCode,
    expiresAt: new Date(session.expiresAtMs).toISOString(),
    intervalSeconds: session.intervalSeconds,
  };
}

/**
 * Begin pairing with an assistant at `address`, either a pairing link or a
 * bare `https://host` URL. A link carries an approved device code, so the
 * first {@link pairingPoll} imports outright; a bare URL mints a challenge
 * whose `userCode` the caller displays for approval on the host.
 *
 * SSRF containment rides on `parsePairingAddress`, which refuses loopback,
 * private-network IP literals, non-https, and tunnel-vendor websites before
 * any request is made, and on {@link postPairingRequest} refusing to follow
 * redirects away from the address that was checked.
 */
export async function pairingStart(
  address: unknown,
): Promise<PairingStartResult> {
  if (typeof address !== "string" || !address.trim()) {
    return invalidAddress("Enter the assistant's address or a pairing link.");
  }
  if (address.length > MAX_PAIRING_ADDRESS_LENGTH) {
    return invalidAddress("That pairing address is too long.");
  }
  const trimmed = address.trim();
  const parsed = parsePairingAddress(trimmed);
  if (!parsed.ok) {
    return invalidAddress(
      addressRejectionMessage(parsed.reason, trimmed),
      parsed.reason,
    );
  }

  sweepExpiredPairings();
  const deviceId = nanoid();

  if (parsed.deviceCode) {
    return openPairingSession(
      {
        publicBaseUrl: parsed.publicBaseUrl,
        deviceCode: parsed.deviceCode,
        deviceId,
        // A link carries no expiry, so bound the session by the TTL the
        // gateway would have minted the challenge with.
        expiresAtMs: Date.now() + REMOTE_WEB_PAIRING_CODE_TTL_MS,
        intervalSeconds: DEFAULT_PAIRING_POLL_INTERVAL_SECONDS,
      },
      null,
    );
  }

  const posted = await postPairingRequest(
    parsed.publicBaseUrl,
    PAIRING_CHALLENGE_PATH,
    {},
  );
  if (!posted.ok) {
    return posted.failure;
  }
  // A refused mint leaves nothing spent, so the same address is worth another
  // attempt; a 200 that is not a challenge is a reply this device cannot use.
  // The gateway never answers the mint with 404, so one means the route is
  // missing at that address rather than a reply worth retrying.
  if (posted.status === 404) {
    return routeMissing();
  }
  if (posted.status !== 200) {
    return retryableGatewayReply(posted.status);
  }
  if (!isChallengeResponse(posted.body)) {
    return unusableChallengeReply();
  }

  const challenge = posted.body;
  return openPairingSession(
    {
      // The gateway self-sourced the URL; its echo is what it minted for.
      publicBaseUrl: challenge.publicBaseUrl,
      deviceCode: challenge.deviceCode,
      deviceId,
      // A challenge expires somewhere inside the code's own TTL, so that TTL
      // is the ceiling: a remote naming a further instant cannot buy itself a
      // longer-lived session.
      expiresAtMs: clampedDeadlineMs(
        challenge.expiresAt,
        Date.now() + REMOTE_WEB_PAIRING_CODE_TTL_MS,
      ),
      intervalSeconds: clampedIntervalSeconds(
        challenge.intervalSeconds,
        DEFAULT_PAIRING_POLL_INTERVAL_SECONDS,
      ),
    },
    challenge.userCode,
  );
}

export interface PairingPollOptions {
  /** The handle {@link pairingStart} returned. */
  handle: unknown;
  /** Optional local name; non-string or empty values are ignored. */
  name?: unknown;
  /** Platform to record for this device; defaults to `desktop`. */
  platform?: unknown;
}

/**
 * One device-code exchange attempt for a live session. Still-pending
 * challenges resolve with the cadence to wait before trying again; an approved
 * one has its guardian token persisted through {@link pairAssistant} in the
 * same call, and the importing caller defines and saves the entry from the
 * returned identity facts.
 *
 * A {@link pairingCancel} that lands while the exchange is in flight ends the
 * attempt with nothing persisted, so a dismissed dialog or an interrupted CLI
 * never leaves credentials for an assistant the user declined to pair.
 */
export async function pairingPoll({
  handle,
  name,
  platform,
}: PairingPollOptions): Promise<PairingPollResult> {
  const key = typeof handle === "string" ? handle : "";
  const session = pendingPairings.get(key);
  if (!session) {
    return unknownSession();
  }
  if (Date.now() >= session.expiresAtMs) {
    pendingPairings.delete(key);
    session.abort.abort();
    return expiredCode();
  }

  const localName = typeof name === "string" && name ? name : undefined;

  const posted = await postPairingRequest(
    session.publicBaseUrl,
    PAIRING_TOKEN_PATH,
    {
      deviceCode: session.deviceCode,
      deviceId: session.deviceId,
      platform: resolveRemoteWebPairingPlatform(platform),
    } satisfies RemoteWebPairingTokenRequest,
    session.abort.signal,
  );
  // A cancel that lands while the gateway is answering: the caller closed the
  // dialog or interrupted the CLI, so the attempt is over and NOTHING is
  // persisted. This is the only guard the import needs, because no await sits
  // between here and `pairAssistant` below. It also outranks the transport
  // failure an aborted request produces, which would otherwise read as the
  // retryable `unreachable`.
  //
  // Residual: a cancel landing after the gateway recorded the device leaves
  // the code spent and a device credential registered gateway-side with
  // nothing local behind it. That row is visible and revocable in the host's
  // paired-devices list, which is where it belongs; keeping nothing locally is
  // what the user asked for.
  if (session.abort.signal.aborted) {
    return unknownSession();
  }
  // The session survives a transport failure so the caller can simply poll
  // again; the device code is untouched until the gateway answers.
  if (!posted.ok) {
    return posted.failure;
  }

  if (posted.status === 202) {
    const pending =
      posted.body as Partial<RemoteWebPairingTokenPendingResponse> | null;
    session.expiresAtMs = clampedDeadlineMs(
      pending?.expiresAt,
      session.expiresAtMs,
    );
    session.intervalSeconds = clampedIntervalSeconds(
      pending?.intervalSeconds,
      session.intervalSeconds,
    );
    return {
      ok: true,
      status: "pending",
      expiresAt: new Date(session.expiresAtMs).toISOString(),
      intervalSeconds: session.intervalSeconds,
    };
  }

  if (posted.status === 404) {
    // The token route never answers 404, so the exchange request never
    // reached the gateway: the route is what failed, not the code.
    pendingPairings.delete(key);
    session.abort.abort();
    return routeMissing();
  }
  // The gateway's verdict on an unknown, expired, denied, or already-spent
  // code: the attempt is over and needs a fresh one.
  if (posted.status === 401 || posted.status === 410) {
    pendingPairings.delete(key);
    session.abort.abort();
    return expiredCode();
  }
  // Anything else left the code exchangeable (the gateway releases it on a
  // repairable failure), so the session stays pollable and the failure is
  // reported as one the caller should retry.
  if (posted.status !== 200) {
    return retryableGatewayReply(posted.status);
  }

  // Past here the gateway has spent the code, so the session goes whether or
  // not the reply is usable and whether or not the local write succeeds; a
  // retry starts from a fresh code. This is the one removal that does NOT
  // abort: the exchange it drops the session for has already succeeded and is
  // persisted right below.
  pendingPairings.delete(key);
  const approved = approvedCredentials(posted.body);
  if (!approved) {
    return unusableGatewayCredentials();
  }

  // The exchange spent the code and minted the credential, so the identity
  // read rides the fresh token: the assistant's own name is the default
  // display name, and its disclosed id (when it named one beyond the "self"
  // placeholder) becomes the entry's id. Both are best-effort — an older
  // gateway or an unreachable surface imports under a locally derived id.
  const remoteAssistantName = await fetchRemoteAssistantName(
    session.publicBaseUrl,
    approved.accessToken,
  );

  const result = pairAssistant({
    credentials: {
      gatewayUrl: session.publicBaseUrl,
      token: approved.accessToken,
      deviceId: session.deviceId,
      refreshToken: approved.refreshToken,
      refreshTokenExpiresAt: approved.refreshTokenExpiresAt,
      refreshAfter: approved.refreshAfter,
      remoteAssistantId: approved.assistantId,
      remoteAssistantName,
    },
    name: localName,
  });
  if (!result.ok) {
    return {
      ok: false,
      reason: "import",
      status: result.status,
      error: result.error,
    };
  }
  return {
    ok: true,
    status: "imported",
    assistantId: result.assistantId,
    name: result.name,
    accessOnly: result.accessOnly,
    gatewayUrl: result.gatewayUrl,
  };
}

/**
 * Forget a pending pairing. True when a live session was dropped.
 *
 * Aborting the session also cuts short an exchange already in flight, so a
 * cancel that beats the gateway's reply can leave the device code unspent, and
 * one that does not still stops {@link pairingPoll} short of persisting
 * anything.
 */
export function pairingCancel(handle: unknown): boolean {
  let dropped = false;
  if (typeof handle === "string") {
    const session = pendingPairings.get(handle);
    if (session) {
      pendingPairings.delete(handle);
      session.abort.abort();
      dropped = true;
    }
  }
  // Swept after the named session goes, so a cancel still aborts an exchange
  // whose session crossed its expiry while the gateway was answering.
  sweepExpiredPairings();
  return dropped;
}
