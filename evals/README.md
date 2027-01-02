# Cadet evals

Benchmarks for ensuring our Cadets achieve Personal Intelligence.

After you've run `setup.sh` from the root, get started by running

```sh
evals run
```

## Decision checks

The greeting rubric sends the final visible reply and its two identity questions to [Baseten Elephant](https://docs.baseten.co/inference/model-apis/decision-models) in one request. The host grades after verifying the conversation. Each question earns its points when the probability of yes is at least 0.5. The trial JSON records the model and probabilities. Authentication failures, missing answers and malformed responses invalidate the trial.

For local runs, set `BASETEN_API_KEY` in the runner environment with access to `decision-models/baseten-elephant-9b-latest`. This also applies when the Cadet runs on local Ollama. Rubrics with only deterministic checks need no Baseten credentials.

The manual **Evals** workflow uses [workload identity federation](https://docs.baseten.co/organization/workload-identity). It requests a GitHub OIDC token with audience `https://api.baseten.co` at grading time and exchanges it for a short-lived Baseten token. The public trust rule ID defaults to this repo's rule. Set the Actions variable `BASETEN_WORKLOAD_IDENTITY_TRUST_RULE_ID` to override it.

Scope the service account to Elephant. The current rule trusts manual workflows on branches in this repository. Anyone who can run a modified workflow on such a branch can use that access.
