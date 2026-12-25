# Shared Linux guest for Firecracker and Baseten. Build from the repo root.
FROM debian:trixie-slim@sha256:4ffb3a1511099754cddc70eb1b12e50ffdb67619aa0ab6c13fcd800a78ef7c7a
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    ca-certificates curl docker.io docker-cli iproute2 iptables procps unzip util-linux \
    && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash -s "bun-v1.3.11"
COPY --from=ghcr.io/blaxel-ai/sandbox@sha256:8ebb596be14ed4c48f6fe4352e9d3de45dc31634dbca2194293187f54aba8647 \
  /sandbox-api /usr/local/bin/sandbox-api
WORKDIR /cadet
COPY . .
RUN bun install --frozen-lockfile --ignore-scripts --filter='./evals' --filter='./cli'
ENTRYPOINT ["/usr/local/bin/sandbox-api"]
CMD []
