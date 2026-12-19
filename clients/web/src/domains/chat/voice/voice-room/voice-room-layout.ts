export const SAFE_AREA_TOP =
  "var(--safe-area-inset-top, env(safe-area-inset-top, 0px))";
export const SAFE_AREA_BOTTOM =
  "var(--safe-area-inset-bottom, env(safe-area-inset-bottom, 0px))";
export const SAFE_AREA_LEFT =
  "var(--safe-area-inset-left, env(safe-area-inset-left, 0px))";
export const SAFE_AREA_RIGHT =
  "var(--safe-area-inset-right, env(safe-area-inset-right, 0px))";

export const VOICE_ROOM_UPPER_ZONE_TOP = `calc(max(4.75rem, 11%) + ${SAFE_AREA_TOP})`;
/** Height of the upper zone. Content is bottom-anchored inside it, so a longer
 *  utterance grows upward and its oldest lines dissolve into the fade. */
export const VOICE_ROOM_UPPER_ZONE_HEIGHT = "18%";

export const VOICE_ROOM_LOWER_ZONE_BOTTOM = `calc(max(4.75rem, 14%) + ${SAFE_AREA_BOTTOM})`;
/** Ceiling on the lower zone. Content is bottom-anchored, so a long response
 *  keeps its newest words on the baseline and fades out the top. */
export const VOICE_ROOM_LOWER_ZONE_MAX_HEIGHT = "28%";

export const VOICE_ROOM_TEXT_MEASURE = "min(36rem, 82vw)";

/**
 * Top-to-bottom dissolve for both zones: with content bottom-anchored, the
 * oldest lines fade out as newer ones push up past the zone's ceiling.
 */
export const VOICE_ROOM_ZONE_FADE =
  "linear-gradient(to bottom, transparent, #000 15%)";

export const VOICE_ROOM_CAPTION_TEXT = "clamp(15px, 2.2vmin, 22px)";

/**
 * Gap between a corner control and the room's edges. One constant so the
 * top-right exit, the camera's top-left view options and the bottom control
 * row sit on the same rhythm.
 */
export const VOICE_ROOM_CORNER_GAP = "1.25rem";

/**
 * Where a corner box hangs off its own edge: the room's gap, or the device's
 * inset on that side where that is deeper. Per side, because a control belongs
 * to the corner it sits in and a cutout is not symmetric.
 */
export const VOICE_ROOM_CORNER_LEFT = `max(${VOICE_ROOM_CORNER_GAP}, ${SAFE_AREA_LEFT})`;
export const VOICE_ROOM_CORNER_RIGHT = `max(${VOICE_ROOM_CORNER_GAP}, ${SAFE_AREA_RIGHT})`;

/**
 * The band the camera status pill is centred in, on the same line as the
 * room's corner chrome. A configured assistant name is arbitrarily long, so
 * without a bound the pill runs under that chrome and off a phone-width room.
 *
 * ONE reserve, taken off both edges: the deepest of the room's corner offset
 * and the two safe-area insets, plus the 3.25rem control a corner holds
 * ({@link VOICE_ROOM_CONTROL_SIZE_CLASS}), plus the 0.5rem gap the pill and
 * that control never close. Each corner holds a single control, so one
 * control's width covers both, and one value covers both sides because a
 * display cutout is not symmetric: a reserve computed per side would differ by
 * the difference between the insets and carry the pill half that far off the
 * room's centre line, which is the line the eye reads it against. The corner
 * controls still hug their own side's inset, so the shallow side gets more
 * clearance than it strictly needs.
 *
 * The pill's floor survives both ends of that. A 320pt portrait room has no
 * side insets to deepen the reserve, and the landscape rooms where the insets
 * do get deep are hundreds of points wider than they are tall. Either way the
 * band stays wider than the pill's own floor, so a long name truncates inside
 * the ceiling the band gives it rather than overhanging a corner.
 */
export const CAMERA_PILL_INSET = `calc(max(${VOICE_ROOM_CORNER_GAP}, ${SAFE_AREA_LEFT}, ${SAFE_AREA_RIGHT}) + 3.75rem)`;

/**
 * How far in from its own edge each flank of the voice room's shutter row
 * sits: flash on the left, flip on the right. One value read by both, so the
 * pair is a mirror image around the shutter. The row publishes it as
 * `--camera-flank-inset` and each flank takes it off its own side.
 *
 * The flanks hang off their edges at {@link VOICE_ROOM_CORNER_GAP}, the gap
 * the room's corner controls hang on, so the four share one column: flash sits
 * under the view options and flip under the minimize chevron. The deeper of
 * the two side safe-area insets takes over where a landscape cutout reaches
 * further in than that gap. The same value on both sides for the reason
 * {@link CAMERA_PILL_INSET} spells out: a cutout is not symmetric, and the
 * flanks are read against each other.
 */
export const CAMERA_ROW_FLANK_INSET = `max(${VOICE_ROOM_CORNER_GAP}, ${SAFE_AREA_LEFT}, ${SAFE_AREA_RIGHT})`;

/**
 * The circle every round control in the room is drawn at: 52px, in every
 * state, the same 3.25rem the pill's band reserves in
 * {@link CAMERA_PILL_INSET}. The row is the same one whether or not the
 * viewfinder is up, and a control that resized as the camera opened would move
 * out from under a thumb already on its way to it.
 */
export const VOICE_ROOM_CONTROL_SIZE_CLASS = "size-13";
