"use client";

import { DocsContent } from "@/app/docs/_components/docs-content";
import { SectionHeading } from "@/app/docs/_components/section-heading";
import { TableOfContents } from "@/app/docs/_components/table-of-contents";

const TOC_ITEMS = [
  { id: "add-a-command", label: "Add a command", level: 2 },
  { id: "test-the-command", label: "Test the command", level: 2 },
  { id: "interactive-edits", label: "Review an edit", level: 2 },
  { id: "command-lookup", label: "Command lookup", level: 2 },
];

export function ExtensibilityBinariesContent() {
  return (
    <>
      <DocsContent
        title="Binaries"
        breadcrumb="Docs / Extensibility / Binaries"
        subtitle="Give the assistant a shell command by shipping an executable in your plugin’s bin directory."
      >
        <section id="add-a-command">
          <SectionHeading id="add-a-command" level={2}>
            Add a command
          </SectionHeading>
          <p className="mb-4 text-zinc-600 dark:text-zinc-400">
            Create <code>bin/</code> beside the plugin manifest. The
            executable’s filename becomes the command name. You can use a
            compiled program or a script whose interpreter is available inside
            the assistant’s environment. On macOS or Linux, try this from your
            plugin root.
          </p>
          <pre className="mb-4 overflow-x-auto rounded-lg bg-zinc-900 p-4 text-sm text-zinc-100">
            <code>{`mkdir -p bin
cat > bin/fieldnotes <<'SCRIPT'
#!/bin/sh
printf 'Note: %s\\n' "$1"
SCRIPT
chmod +x bin/fieldnotes`}</code>
          </pre>
          <p className="mb-4 text-zinc-600 dark:text-zinc-400">
            Commit the executable bit. Include usage examples in a plugin skill
            so the assistant knows when to call the command. Binaries run
            through Bash and do not add entries to the model’s tool catalog.
          </p>
        </section>
        <section id="test-the-command">
          <SectionHeading id="test-the-command" level={2}>
            Test the command
          </SectionHeading>
          <p className="mb-4 text-zinc-600 dark:text-zinc-400">
            Install and enable the plugin. In a Cadet conversation, ask the
            assistant to run these commands with the Bash tool. Approve the
            request if prompted.
          </p>
          <pre className="mb-4 overflow-x-auto rounded-lg bg-zinc-900 p-4 text-sm text-zinc-100">
            <code>{`command -v fieldnotes
fieldnotes "Pack lunch"`}</code>
          </pre>
          <p className="mb-4 text-zinc-600 dark:text-zinc-400">
            The first command should print the path to your plugin’s executable.
            The second should print <code>Note: Pack lunch</code>.
          </p>
          <p className="mb-4 text-zinc-600 dark:text-zinc-400">
            From a terminal, <code>assistant tools run bash</code> runs the same
            tool noninteractively. If the command requires Guardian approval,
            the CLI denies it. Use the conversation to approve it.
          </p>
          <pre className="mb-4 overflow-x-auto rounded-lg bg-zinc-900 p-4 text-sm text-zinc-100">
            <code>{`assistant tools run bash --input '{"command":"command -v fieldnotes"}'`}</code>
          </pre>
        </section>
        <section id="interactive-edits">
          <SectionHeading id="interactive-edits" level={2}>
            Review an edit
          </SectionHeading>
          <p className="mb-4 text-zinc-600 dark:text-zinc-400">
            A Bun executable can ask the Guardian to edit a draft before saving
            it. Run it in the foreground from an interactive web conversation.
            Cadet renders the title, one text area and two actions as plain
            text.
          </p>
          <pre className="mb-4 overflow-x-auto rounded-lg bg-zinc-900 p-4 text-sm text-zinc-100">
            <code>{`#!/usr/bin/env bun
import { requestInteraction } from "@mycadet/plugin-api";

const result = await requestInteraction({
  title: "Save this note?",
  fields: [{ type: "textarea", name: "note", value: "Pack lunch" }],
  accept: { label: "Save note" },
  dismiss: { label: "Discard" },
});

if (result.accepted) {
  console.log(result.values.note);
}`}</code>
          </pre>
          <p className="mb-4 text-zinc-600 dark:text-zinc-400">
            Only explicit acceptance returns the edited text. Dismissal or a
            chat reply returns <code>accepted: false</code>. Each Bash call can
            request one decision. The shell timeout still applies, so defer any
            writes until after acceptance. Standalone CLI and background calls
            lack an interactive session and the helper throws.
          </p>
          <p className="mb-4 text-zinc-600 dark:text-zinc-400">
            The request and response use temporary files. Keep secrets out of
            the form and use Cadet’s permission system for privileged actions.
          </p>
        </section>
        <section id="command-lookup">
          <SectionHeading id="command-lookup" level={2}>
            Command lookup
          </SectionHeading>
          <p className="mb-4 text-zinc-600 dark:text-zinc-400">
            Each new Bash launch appends enabled plugins’ <code>bin/</code>{" "}
            directories to <code>PATH</code> in install path order. Existing
            workspace and system commands win, so choose a distinctive name.
            Disabling or uninstalling a plugin takes effect on the next launch.
            Your own terminal’s search path stays unchanged.
          </p>
          <p className="mb-0 text-zinc-600 dark:text-zinc-400">
            If the command is missing, check that the manifest is valid, the
            file is executable and the <code>bin/</code> directory resolves
            inside the plugin.
          </p>
        </section>
      </DocsContent>
      <TableOfContents items={TOC_ITEMS} />
    </>
  );
}
