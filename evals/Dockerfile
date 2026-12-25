# Shared Linux guest for Firecracker and Baseten. Build from the repo root.
FROM ollama/ollama
ENV OLLAMA_HOST=127.0.0.1:11434 OLLAMA_MODELS=/models
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    ca-certificates curl git iproute2 openssl procps sqlite3 unzip util-linux \
    && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash -s "bun-v1.3.11"
COPY --from=ghcr.io/blaxel-ai/sandbox@sha256:8ebb596be14ed4c48f6fe4352e9d3de45dc31634dbca2194293187f54aba8647 \
  /sandbox-api /usr/local/bin/sandbox-api
# Firecracker has no network. Populate the model cache at image build time.
RUN set -e; ollama serve & pid=$!; trap 'kill "$pid"' EXIT; \
    for i in $(seq 30); do ollama list && break; sleep 1; done; \
    ollama pull qwen3.5:4b
WORKDIR /cadet
COPY . .
RUN bun install --frozen-lockfile --ignore-scripts --filter='./evals' --filter='./cli' \
    --filter='./assistant' --filter='./assistant/src/api' --filter='./gateway' --filter='./credential-executor'
ENTRYPOINT ["/usr/local/bin/sandbox-api"]
CMD []
