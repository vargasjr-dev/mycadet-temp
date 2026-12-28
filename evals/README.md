# Cadet evals

Benchmarks for ensuring our Cadets achieve Personal Intelligence.

After you've run `setup.sh` from the root, get started by running

```sh
evals run
```

For a single local greeting, run `evals run --filter greet`. The default
profile runs Qwen 3.5 4B in Ollama alongside a fresh Docker Cadet. Progress
goes to stderr, including elapsed time every 15 seconds during long stages.
The report shows the Guardian prompt and verified Cadet reply before the
score. On failure, check `failedStage` and `error` in the printed run
directory's scenario JSON. Invalid trials receive no score.

For a cold start, budget **20 GB free on Docker's filesystem** with a
copy-on-write driver. This is an estimate for Linux amd64 with Cadet 0.14.2.
The expanded images and model total about 11.7 GB (Ollama 5.1 GB, Qwen
3.3 GB, Cadet services 3.3 GB). Some stores also retain about 4.7 GB of
compressed image layers. Check `docker info --format '{{.Driver}}'` before
running on small disks. The `vfs` driver makes full layer copies and can
require much more space. Docker reuses the images and the
`cadet-evals-models` volume across trials.
