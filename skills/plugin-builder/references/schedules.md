# Schedules

Run something on a recurring schedule: a prompt the Assistant works through, or a script. A plugin ships each schedule as a directory under `schedules/<name>/`, and the Assistant keeps a matching row in its schedule list in step with it.

## What a schedule is

A declared schedule is a directory holding a `config.json` and exactly one entrypoint:

- **`index.md`** runs in **execute** mode. Its body is the prompt: each firing starts a full Assistant turn with it, with tools, in a conversation of its own.
- **`index.sh`** runs in **script** mode. The scheduler runs the script through the interpreter its `#!` line names (`sh` when there is none), without involving the model.

```
my-plugin/
└── schedules/
    ├── morning-digest/
    │   ├── config.json
    │   └── index.md
    └── nightly-sync/
        ├── config.json
        └── index.sh
```

Declared schedules are recurring only. There is no one-shot form, and an RRULE that fires exactly once (`COUNT=1`) is rejected.

## config.json reference

Unknown keys are rejected, so a typo fails loudly rather than being ignored.

| Field               | Type                | Required | Description                                                                                                                                                                     |
| ------------------- | ------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `expression`        | `string`            | Yes      | When the schedule fires: a cron expression (`"0 9 * * *"`) or an RRULE with its `DTSTART`.                                                                                      |
| `expression_syntax` | `"cron" \| "rrule"` | No       | Which syntax `expression` uses. Detected from the expression when omitted.                                                                                                      |
| `timezone`          | `string`            | No       | IANA timezone the expression is read in (`"America/New_York"`). Defaults to the Assistant's timezone.                                                                           |
| `description`       | `string`            | No       | Shown with the schedule in the schedule list.                                                                                                                                   |
| `max_retries`       | `integer ≥ 0`       | No       | How many times a failed run is retried. Defaults to 3.                                                                                                                          |
| `retry_backoff_ms`  | `integer ≥ 0`       | No       | Wait before a retry, in milliseconds. Defaults to 60000.                                                                                                                        |
| `quiet`             | `boolean`           | No       | Execute mode: skip the automatic notification after a successful run. A prompt that delivers its own result (for example with `assistant notifications send`) stays unaffected. |
| `inference_profile` | `string`            | No       | Inference profile (a key in `llm.profiles`) the run's turn uses.                                                                                                                |
| `timeout_ms`        | `integer`           | No       | Script mode: how long the script may run, from 1000 to 1800000 ms. Defaults to 60000.                                                                                           |
| `enabled`           | `boolean`           | No       | Ship the schedule switched off. Defaults to true.                                                                                                                               |

## Lifecycle

The Assistant reconciles declared schedules against its schedule list whenever plugins are loaded, installed, upgraded, enabled, or disabled.

- **Install.** Each declaration becomes a schedule row, linked to it by `plugin:<plugin>/<schedule>`. The guardian is notified of a new, enabled schedule; one shipped with `enabled: false` is added silently.
- **Upgrade.** Editing a declaration's files updates its row in place and notifies the guardian that its definition changed. A changed `expression` or `timezone` recomputes the next run.
- **The user's switch wins.** Turning a declared schedule on or off in the app is kept across upgrades, disables, and reinstalls; `enabled` in `config.json` is only the default.
- **Disable or uninstall.** Disabling the plugin pauses its schedules. Uninstalling pauses them without deleting their rows or run history, so a reinstall picks them back up.
- **A broken declaration fails only itself.** A declaration that does not parse (bad JSON, an invalid expression, no entrypoint or two of them, an unknown key) is reported to the guardian once and loads nothing; sibling schedules keep loading. An execute schedule that was already running keeps its last good definition; a script schedule is paused until its declaration parses again, since the script on disk is no longer the one that was reviewed.
- **Only activated plugins.** A plugin directory the Assistant has not brought up (nothing has run its `init`) arms no schedules.

## Anatomy of a schedule

```json
// schedules/morning-digest/config.json
{
  "expression": "0 8 * * 1-5",
  "timezone": "Europe/London",
  "description": "Weekday morning digest",
  "quiet": true
}
```

```markdown
<!-- schedules/morning-digest/index.md -->

Summarize what changed in my inbox and calendar since yesterday, then send me the summary with `assistant notifications send`.
```

`index.md` must not carry frontmatter: all configuration lives in `config.json`.
