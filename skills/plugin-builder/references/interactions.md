# Guardian interactions

Use `requestInteraction` when a Guardian needs to review or edit a draft before the plugin acts. The pending-interactions engine associates the request with the current conversation. In a hook or tool, pass the conversation ID from the invocation context if the process has no ambient conversation.

```ts
import { requestInteraction } from "@mycadet/plugin-api";

const decision = await requestInteraction({
  title: "Save this note?",
  fields: [{ type: "textarea", name: "note", value: "Pack lunch" }],
  accept: { label: "Save note" },
  dismiss: { label: "Discard" },
});

if (decision.accepted) {
  console.log(decision.values.note);
}
```

The optional second argument accepts `conversationId`, `signal` and `timeoutMs` (default 120,000, maximum 1,800,000). An existing conversation in the process environment takes precedence. The calling process must stay alive until the result arrives.

Use distinct plain-text labels and one textarea with a nonempty initial value of up to 4,096 characters. Only explicit acceptance returns an edited value. Dismissal, cancellation and expiry return `{ accepted: false }`. Treat this as input, never as a permission grant. Keep secrets out of the form.

Inspect outstanding requests with `assistant pending list --kind plugin`. Listings omit draft contents.
