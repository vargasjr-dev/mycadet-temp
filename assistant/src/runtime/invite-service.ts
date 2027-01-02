import { startInviteCall } from "../calls/call-domain.js";
import { resolveGuardianName } from "../prompts/user-reference.js";

type IngressResult<T> = { ok: true; data: T } | { ok: false; error: string };

/**
 * Place the outbound provider call for a voice invite. Invite lifecycle
 * validation (existence, active status, expiry, phone channel) is the
 * gateway's responsibility — it reads its canonical row and relays the
 * resolved call fields here; the daemon only performs the provider call.
 */
export async function triggerInviteCall(params: {
  phoneNumber?: string;
  friendName?: string | null;
  guardianName?: string | null;
}): Promise<IngressResult<{ callSid: string }>> {
  const phoneNumber = params.phoneNumber?.trim();
  if (!phoneNumber) {
    return { ok: false, error: "phoneNumber is required" };
  }
  // An empty friendName falls through to the neutral "Hi there" greeting
  // downstream rather than substituting the channel address.
  const friendName = params.friendName?.trim() || "";
  // Guardian label is resolved at runtime by the relay; mirror the value
  // into the session so STT hints continue to seed correctly.
  const guardianName = params.guardianName || resolveGuardianName() || "";
  const result = await startInviteCall({
    phoneNumber,
    friendName,
    guardianName,
  });
  if (!result.ok) {
    return { ok: false, error: result.error };
  }
  return { ok: true, data: { callSid: result.callSid } };
}
