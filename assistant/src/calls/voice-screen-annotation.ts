import { shouldAttachHostProxyForCapability } from "../daemon/host-proxy-preactivation.js";
import type { ToolContext } from "../tools/types.js";

/**
 * The pointing contract for a voice leg with a live screen share, formerly the
 * `screen-annotation` bundled skill (folded into `computer-use`). The voice
 * preload inlines it rather than loading the full skill body: a voice turn
 * that points needs only this, not the desktop-driving guidance.
 */
const VOICE_POINTING_CONTRACT = [
  "Point at the user's shared screen with assistant clients exec default point-at --marks '<JSON array>' (marks down with assistant clients exec default clear-marks). The marks point while you talk — they never click, type, or drive anything.",
  '- Prefer an arrow by name: {"target": "color balance", "caption": "Click this"}. Use the control\'s own label; a failed lookup returns accessibility names that may differ from visible labels — retry with a returned name only when it identifies the intended control, and never invent internal names.',
  "- When names cannot identify it (region, ring request, ambiguous or failed lookup), draw a ring with tight x/y/width/height bounds — fractions 0 to 1 of the shared surface, the box of the thing itself, measured from the frame you were last shown. Get a fresh view first if anything has moved; marks measured before a share move are refused.",
  '- One mark at a time: point, talk, then point at the next step. Captions are short imperatives ("Click Share"), 80 characters max — say the rest out loud. Take marks down with assistant clients exec default clear-marks when the step is done or the conversation moves on.',
].join("\n");

export async function loadVoiceScreenAnnotation(
  context: ToolContext,
): Promise<string | null> {
  if (
    !shouldAttachHostProxyForCapability(
      "host_cu_annotate",
      context.transportInterface,
      context.sourceActorPrincipalId,
    )
  ) {
    return null;
  }
  return [
    "The user is sharing their screen. The pointing contract is preloaded for this turn; use assistant clients exec when pointing at the shared screen.",
    VOICE_POINTING_CONTRACT,
  ].join("\n\n");
}
