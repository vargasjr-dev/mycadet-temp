#!/bin/sh
set -eu
# The guest owns its daemon. No host socket or credentials are forwarded.
unset DOCKER_HOST DOCKER_CONTEXT
dockerd --host=unix:///var/run/docker.sock >/tmp/dockerd.log 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT
for i in $(seq 30); do
    if docker info >/dev/null 2>&1; then break; fi
    if ! kill -0 "$pid" 2>/dev/null || [ "$i" = 30 ]; then
        tail -n 20 /tmp/dockerd.log >&2
        exit 1
    fi
    sleep 1
done

# The offline Firecracker disk includes the images and model. Baseten can
# pull them on demand through the same Docker profile as the bare runner.
if [ -f /images.tar.gz ]; then
    docker load -i /images.tar.gz >&2
    docker run --rm -i -v cadet-evals-models:/models busybox tar -C /models -xf - < /models.tar
fi
bun /cadet/evals/src/worlds/guest.ts "$1"
