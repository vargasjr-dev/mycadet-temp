Answers all four review comments on #1254.

**1. Delete the gateway-architecture doc + fix the failing docs release job**

`clients/docs/src/content/internals/gateway-architecture.md` and its page are deleted (zero remaining references).

On the release job: Docs Release has been red since Nov 28 — 7 straight failures, all on "Build the docs app" (the dev-leg run cancels via concurrency; the production leg fails). Reproduced locally under real Node: `ReferenceError: window is not defined` while prerendering. Root cause is #1185: `docs-nav.tsx` wraps every nav href in `new URL(child.href, window.location.origin)` — a render-time `window` access, which prerendering cannot survive. All 70 nav hrefs are internal routes, so the wrapper was a same-origin no-op anyway. Fix: pass the href to `<Link>` directly and type the nav interfaces' `href` as `Route` (what the `new URL(...)` wrapper was dodging — typed routes require `Route`, plain `string` doesn't satisfy the Link prop). Docs build now completes: 92/92 pages prerender, exit 0. Also fixed the docs package's pre-existing lint reds (2 unused imports in `roadmap-content.tsx` from the roadmap rework, 3 curly-one-line-ifs in `downloads-grid.tsx`) — docs lint is 0 errors now.

**2. Delete test writes of an empty gateway object**

The `writeConfig({ gateway: {} })` calls in `config-file-watcher.test.ts` (the "from scratch" Twilio test wrote an empty gateway object just to create the file — its spurious first event even forced a `toHaveLength(2)` assertion) and `tunnel/client.test.ts` (empty gateway object seeded + asserted only to prove the client round-trips unknown keys) are deleted.

**3. Nuke `routingEntries` entirely**

You're right — it makes no sense in either shape. Verified nothing ever wrote it: no `ROUTING_ENTRIES` env setter anywhere, no daemon/CLI/Dockerfile/compose writer of `gateway.routingEntries` — the only seeders were the tests themselves. Deleted end to end:

- `GatewayConfig` loses `routingEntries`; `RoutingEntry` type, `parseRoutingEntries`, the `ROUTING_ENTRIES` env read, and the whole workspace-config read go with it (`readWorkspaceConfig` existed only for this). **The gateway now reads nothing from the workspace config at all** — `loadConfig()` is env-only, completing that arc.
- `resolveAssistant` loses its conversation_id/actor_id entry loops (and its config arg). A gateway fronts exactly one daemon, so any identified event resolves to the local assistant; the no-identity guard stays.
- `socket-mode.ts` loses `isChannelSubscribed` and the routing-entries catch-up arm.
- `routing/types.ts` routeSource narrows to `"default" | "phone_number"`.

Behavior notes (all unobservable in practice since nothing set entries): reconnect catch-up fans out over known DM channels + tracked threads only; reactions/edits/deletes in an unsubscribed, non-DM channel are now dropped (they were admitted via the never-populated subscription branch); the Telegram attachment gating etc. route via the default assistant as before. ~40 test fixtures lost their `routingEntries` seeds; tests that pinned the entry-driven branches (subscribed-channel admission, non-Slack-key filtering, actor-routed resolution) are deleted; the catch-up tests ride the surviving mechanisms (known-DM seed via `contact_channels`, tracked threads).

**4. Delete the arg**

`tryIpcProxy(req, _config)` → `tryIpcProxy(req)` — the config was unused since the auth middleware dropped its options. Same treatment for `resolveAssistantByPhoneNumber`'s and `normalizeSlackBlockActions`'s now-unused config params.

Gates: gateway tsc clean, lint 0 errors / 1375 warnings (under main's 1379), all 40+ touched suites green per-process; docs tsc clean, lint 0 errors, 167 tests pass, `next build` 92/92 pages under Node.
