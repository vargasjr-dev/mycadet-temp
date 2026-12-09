/**
 * Scope profile resolver and scope-check utilities.
 *
 * Each scope profile maps to a fixed set of permission scopes. The
 * mapping is intentionally hard-coded — profile definitions are a
 * policy decision, not a runtime configuration.
 */

import type { AuthContext, Scope, ScopeProfile } from "./types.js";

// ---------------------------------------------------------------------------
// Profile -> scope mapping
// ---------------------------------------------------------------------------

const PROFILE_SCOPES: Record<ScopeProfile, ReadonlySet<Scope>> = {
  actor_client_v1: new Set<Scope>([
    "chat.read",
    "chat.write",
    "approval.read",
    "approval.write",
    "settings.read",
    "settings.write",
    "attachments.read",
    "attachments.write",
    "calls.read",
    "calls.write",
  ]),
  // A non-guardian principal. Excludes the settings and call scopes
  // `actor_client_v1` carries: those reach the control plane, which
  // only the guardian may write.
  // Carries no read scope. The routes behind `chat.read`, `approval.read` and
  // `attachments.read` take a caller-supplied conversation or attachment id
  // and never check who is asking, so they return the guardian's data to any
  // holder. Each read is added back once its routes filter by caller.
  contact_client_v1: new Set<Scope>([
    "chat.write",
    "approval.write",
    "attachments.write",
  ]),
  // The daemon's own skill-tool sandbox children placing and inspecting
  // phone calls (the twilio plugin's call tools). Capability-scoped, not
  // trust-derived: a sandbox subprocess presenting this profile may start,
  // inspect, and cancel calls — nothing else. Narrow, like speech_relay_v1.
  daemon_calls_v1: new Set<Scope>(["calls.read", "calls.write"]),
  gateway_ingress_v1: new Set<Scope>(["ingress.write", "internal.write"]),
  gateway_service_v1: new Set<Scope>([
    "chat.read",
    "chat.write",
    "settings.read",
    "settings.write",
    "attachments.read",
    "attachments.write",
    "internal.write",
  ]),
  local_v1: new Set<Scope>(["local.all"]),
  // A grant minted for a third-party CLI to reach the OAuth passthrough
  // route. `enforcePolicy` admits it only where the route's policy names
  // oauth.proxy, so a route naming no scope refuses it too.
  oauth_proxy_v1: new Set<Scope>(["oauth.proxy"]),
  // Cloud speech relay only (ATL-1033): the daemon's relay-dial token must
  // not open any other edge-scoped route.
  speech_relay_v1: new Set<Scope>(["speech.relay"]),
  ui_page_v1: new Set<Scope>(["settings.read"]),
};

const EMPTY_SCOPES: ReadonlySet<Scope> = new Set();

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

const scopesByProfile = new Map(Object.entries(PROFILE_SCOPES));

/** Resolve a scope profile name to its grants. Unknown names have no grants. */
export function resolveScopeProfile(profile: string): ReadonlySet<Scope> {
  return scopesByProfile.get(profile) ?? EMPTY_SCOPES;
}

/** Check whether the auth context includes a specific scope. */
export function hasScope(ctx: AuthContext, scope: Scope): boolean {
  return ctx.scopes.has(scope);
}

/** Check whether the auth context includes all of the given scopes. */
export function hasAllScopes(ctx: AuthContext, ...scopes: Scope[]): boolean {
  return scopes.every((s) => ctx.scopes.has(s));
}

// ---------------------------------------------------------------------------
// Profile breadth
// ---------------------------------------------------------------------------

/**
 * Whether a profile is broad enough to stand for its caller on a route that
 * names no scope of its own. A profile marked `false` is minted for a single
 * route and handed to code outside this install's trust boundary, so it
 * reaches only a route whose policy names the scope it carries.
 *
 * Exhaustive over `ScopeProfile`, so a new profile has to be classified here
 * rather than inheriting whichever answer the compiler allows.
 */
const BROAD_SCOPE_PROFILES: Record<ScopeProfile, boolean> = {
  actor_client_v1: true,
  // Narrow: a route naming no scope is a route no one has judged a contact
  // against, so it refuses them rather than admitting any valid token.
  contact_client_v1: false,
  // Narrow: the calls sandbox profile reaches only the routes that name the
  // calls scopes — an unjudged route refuses it.
  daemon_calls_v1: false,
  gateway_ingress_v1: true,
  gateway_service_v1: true,
  local_v1: true,
  oauth_proxy_v1: false,
  speech_relay_v1: false,
  ui_page_v1: true,
};

const broadByProfile = new Map(Object.entries(BROAD_SCOPE_PROFILES));

/** True for profiles limited to routes that explicitly accept their scope. */
export function isNarrowScopeProfile(profile: string): boolean {
  return broadByProfile.get(profile) !== true;
}
