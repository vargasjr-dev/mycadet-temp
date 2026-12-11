# Slash commands

Give the user a shortcut: typing `/<name>` in a conversation sends a prompt your plugin wrote. A plugin ships each command as a markdown file under `commands/<name>.md`.

## What a command is

A command is a reusable prompt, not code. When a message starts with `/<name>`, the Assistant replaces it with the command's body before the turn runs, and the expanded text is what the model receives and what is kept in the conversation. A command adds no tool, hook, or background job.

```
my-plugin/
└── commands/
    ├── standup.md
    └── review.md
```

The file name is the command name: lowercase letters, digits, and dashes (`standup.md` is `/standup`). Files with other names or extensions are ignored.

## File reference

A command file is an optional frontmatter block followed by the prompt body. The body is required.

| Field         | Type     | Required | Description                                                                        |
| ------------- | -------- | -------- | ---------------------------------------------------------------------------------- |
| `description` | `string` | No       | One line shown next to the command in `/commands`. Defaults to "Run this command". |

### Arguments

Whatever the user types after the command name is its arguments.

- Every `$ARGUMENTS` in the body is replaced with them.
- A body without `$ARGUMENTS` gets non-empty arguments appended after a blank line.

## Resolution order

- **Built-in commands win.** A plugin command named like a built-in (`/compact`, `/model`, `/commands`, `/btw`, `/fork`, and the others the Assistant handles) is skipped and logged.
- **The first plugin wins a shared name.** When two plugins ship the same command, the plugin whose name sorts first keeps it; the other is skipped and logged.
- **Only active plugins.** Commands from a disabled plugin, or from a plugin directory the Assistant has not brought up, are not available.
- **Edits apply to the next message.** Command files are read when a command is used, so changing one needs no restart.

`/commands` lists plugin commands after the built-in ones, with the plugin that provides each.

## Anatomy of a command

```markdown
---
description: Draft my standup update
---

Draft a short standup update about $ARGUMENTS. Use three bullets: done, next, blocked. Keep each under 15 words.
```

Typing `/standup the billing migration` sends "Draft a short standup update about the billing migration. Use three bullets: …".
