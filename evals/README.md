# Cadet evals

Run the lifecycle check from the repository root with Bun, Docker and the
`cadet` CLI on PATH.

```sh
bun evals/src/cli.ts smoke
bun evals/src/cli.ts smoke --source .
```

The default uses the images selected by `cadet hatch --remote docker`.
Use `--source` to build from a checkout. The CLI's three image overrides
(`CADET_ASSISTANT_IMAGE`, `CADET_GATEWAY_IMAGE`, `CADET_CREDENTIAL_EXECUTOR_IMAGE`)
also work with the default.

Each trial creates private CLI state in the test environment, hatches a
uniquely named assistant, runs `assistant --version` through `cadet exec`,
and retires that instance. The check needs no model credentials and produces
no behavioral score. It only verifies the lifecycle and command path.

On interruption the runner lets the current command finish before cleanup.
If retirement fails, the command exits unsuccessfully and prints the instance
name and state directory. On Linux or macOS retry with those values:

```sh
CADET_ENVIRONMENT=test XDG_CONFIG_HOME="$state/config" XDG_DATA_HOME="$state/data" \
  XDG_STATE_HOME="$state/state" cadet retire "$instance" --yes
```

Run `bun run test` and `bun run typecheck` from this directory. The tests
substitute a local CLI executable and need no Docker daemon.
