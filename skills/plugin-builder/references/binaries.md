# Binaries

Use `bin/<name>` for a command the assistant can run through Bash. Choose a distinctive filename. The plugin directory name does not prefix the command. Use `tools/<name>.ts` for a model-visible tool with a typed input schema.

1. Create an executable under the plugin root, alongside the manifest. For example, save this POSIX script as `bin/fieldnotes` and run `chmod +x bin/fieldnotes`. Commit the executable bit.

   ```sh
   #!/bin/sh
   printf 'Note: %s\n' "$1"
   ```

2. Ensure the target environment has the interpreter or a compatible compiled executable. Document the command and its arguments in the plugin's skill so the assistant knows when to use it.
3. Install and enable the plugin. In a conversation, ask the assistant to run `command -v fieldnotes` through the Bash tool to check which executable wins, then `fieldnotes "Pack lunch"` to verify argument handling. The CLI equivalent, `assistant tools run bash --input '{"command":"command -v fieldnotes"}'`, runs noninteractively and denies requests that require Guardian approval.

The Bash tool appends enabled plugins' top-level `bin/` directories to the existing PATH in install path order. A fresh invocation picks up installs, toggles and removals. If lookup fails, check the manifest, executable permissions, and whether `bin/` resolves inside the plugin. Installing a plugin leaves the user's own terminal PATH unchanged.

## Ask the Guardian to review an edit

A foreground binary running in an interactive Guardian conversation with a supported UI can request one editable decision per Bash call. Import the helper in a Bun script under `bin/`.

```ts
import { requestInteraction } from "@mycadet/plugin-api";

const result = await requestInteraction({
  title: "Save this note?",
  fields: [{ type: "textarea", name: "note", value: "Pack lunch" }],
  accept: { label: "Save note" },
  dismiss: { label: "Discard" },
});

if (result.accepted) {
  console.log(result.values.note);
}
```

Use plain text and distinct action labels. The single field accepts up to 4,096 characters. Only the accept button returns the edited value. Dismissal and chat replies return `{ accepted: false }`. The shell timeout still applies. Cancellation or termination can end the process without returning a result. Background jobs and standalone CLI calls have no interactive context and the helper throws.

The host owns the conversation and renders the controls. Treat the response as user input, never as a permission grant. Use the existing approval and secret prompts for privileged actions and credentials. Avoid sensitive content in the form. A private temporary directory holds the request and response until the command exits.
