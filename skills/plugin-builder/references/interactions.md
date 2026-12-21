# Guardian interactions

Call `requestInteraction` from a plugin hook, tool, route or a Bun entry point under `bin/`. The host identifies the owner from the active plugin or the entry point. The current conversation takes precedence over the optional second argument `{ conversationId }`.

```ts
import { requestInteraction } from "@mycadet/plugin-api";

const { requestId } = await requestInteraction({
  title: "Save this note?",
  resource: { type: "note" },
  fields: [{ type: "textarea", name: "note", value: "Pack lunch" }],
  accept: { label: "Save note", command: ["fieldnotes", "save"] },
  dismiss: { label: "Discard" },
});
```

The caller can exit as soon as registration returns. An outstanding draft survives later turns and daemon restarts. Open drafts exist only in the pending store. Inspect outstanding requests with `assistant pending list --kind plugin`. Listings omit draft contents.

The host runs the stored argument list directly in the plugin directory. The first item names an executable in the same plugin’s `bin/` directory. Remaining items are literal arguments. For example, `["fieldnotes", "save"]` invokes `bin/fieldnotes save`. Omit the dismissal command to discard without running anything.

Read one JSON decision from standard input. An executable `bin/fieldnotes` could handle the save command as follows.

```ts
#!/usr/bin/env bun
import type { InteractionResponseContext } from "@mycadet/plugin-api";
import { saveNote } from "../lib/notes";

if (process.argv[2] === "save") {
  const decision: InteractionResponseContext = await Bun.stdin.json();
  if (!decision.accepted) throw new Error("Expected an accepted note");
  await saveNote(decision.requestId, decision.values.note);
}
```

The input includes `requestId`, `conversationId`, `messageId` and `accepted`. At registration the host assigns a distinct `messageId` to the response and reuses it on retries. Store it with `conversationId` to find the decision in history later. Only acceptance includes edited `values`. Keep user input out of command arguments. Use distinct plain-text labels and one textarea with a nonempty initial value of up to 4,096 characters. Keep secrets out of the form.

Exit zero after saving. A nonzero exit or 30-second timeout leaves the request open for retry. Key writes by request ID so retrying after a crash cannot duplicate a save.

The host reserves the `harness_` prefix for synthetic calls. Registering a tool with that prefix logs a warning and skips that tool. On resolution the host writes the `harness_request_interaction` tool use and its result together. The call ID is `requestId`. The result row has the callback’s `messageId`, which appears in `mergedMessageIds` on the displayed turn. History records the outcome without copying the draft, edited text or commands. If you declare `resource`, acceptance includes a reference to the saved object. The host records provenance in `owner` with kind `plugin` and the plugin name as its ID. The separate `resource` reference identifies the object within that plugin. Its ID defaults to `requestId`. Supply `resource.id` for a different stable key. Use an immutable object so the reference keeps its original meaning. Dismissals omit the resource.
