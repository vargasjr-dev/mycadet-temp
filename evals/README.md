# Cadet evals

Benchmarks for ensuring our Cadets achieve Personal Intelligence.

After you've run `setup.sh` from the root, get started by running

```sh
evals run
```

Compare two profiles with three fresh trials per scenario and profile.

```sh
evals run --profile qwen3.5-4b qwen3-4b --trials 3
```

The first profile is the baseline. Each run saves `summary.json` and the
individual trial records under `evals/runs/<run-id>/`.
