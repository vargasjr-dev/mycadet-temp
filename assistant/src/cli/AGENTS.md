# CLI conventions

## Invoke logic directly, not over IPC

The `cliIpcCall` pattern is **deprecated**. New commands call the logic they
need directly (the persistence layer is safe to invoke from the CLI process,
and the sync event bus hands publishes off to the daemon), and existing
call sites migrate to direct invocation as they are touched. The daemon and
the CLI share the workspace's SQLite database, so reads and writes work
in-process; see `conversations-groups.ts` for the shape.

## Hoist nothing daemon-internal

Keep the CLI's static import graph small: every `assistant …` invocation
loads each command file's top-level imports, including the bash-tool fast
path that runs one small verb. Static imports may only resolve to
non-relative specifiers, the CLI's own tree (`src/cli/**`), or the shared
non-daemon leaf zones (`util/`, `ipc/`, `types/`, `version`) — the
`cli/no-daemon-internals` lint rule enforces this. Reach everything else
under `src/` with a dynamic `import()` inside the action; type-only imports
are always fine.
