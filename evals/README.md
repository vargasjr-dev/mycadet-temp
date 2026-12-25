# Cadet evals

Benchmarks for ensuring our Cadets achieve Personal Intelligence.

After you've run `setup.sh` from the root, get started by running

```sh
evals run
```

With Docker running, the default Cadet Profile starts Ollama and caches
Qwen3.5 4B in a Docker volume on first use. Each trial gets a fresh Cadet.
Find the ungraded trial records in `evals/runs/<run-id>/`.
