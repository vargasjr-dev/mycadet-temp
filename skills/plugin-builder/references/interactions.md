# Guardian interactions

Call `requestInteraction` from a plugin hook, tool, route or a Bun entry point under `bin/`. The host identifies the owner from the active plugin or the entry point. The current conversation takes precedence over the optional second argument `{ conversationId }`.

```ts
import { requestInteraction } from "@mycadet/plugin-api";

const { requestId } = await requestInteraction({
  title: "Save this note?",
  fields: [{ type: "textarea", name: "note", value: "Pack lunch" }],
  accept: { label: "Save note", action: "notes.save" },
  dismiss: { label: "Discard" },
});
```

The caller can exit as soon as registration returns. An outstanding draft survives later turns and daemon restarts. The request ID acknowledges registration only. Inspect outstanding requests with `assistant pending list --kind plugin`. Listings omit draft contents.

Export a handler in `hooks/interaction-response.ts` in the same plugin. The host selects the action from the stored request. Omit the dismissal action to discard without invoking a hook.

```ts
import type { InteractionResponseContext } from "@mycadet/plugin-api";
import { saveNote } from "../lib/notes";

export default async function respond(ctx: InteractionResponseContext) {
  if (ctx.accepted && ctx.action === "notes.save") {
    await saveNote(ctx.requestId, ctx.values.note);
  }
}
```

Use distinct plain-text labels and one textarea with a nonempty initial value of up to 4,096 characters. Only acceptance delivers edited values. Treat these as input, never as permission to run a tool. Keep secrets out of the form.

Throw on failure to keep the request open for retry. Key writes by request ID so retrying after a crash cannot duplicate a save.
