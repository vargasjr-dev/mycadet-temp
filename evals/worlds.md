# Trial worlds

`evals run` defaults to `--world bare`. The local runner starts Docker containers for Cadet and Ollama.

The other worlds use a fresh Linux guest per trial. Inside it, Cadet runs through the checkout CLI with `--remote local` and connects to the guest's Ollama on loopback. Build the guest from the repository root and rebuild after changes to the runner, Cadet or profile. Use a clean checkout so local files stay out of the image.

```sh
docker build --platform linux/amd64 -f evals/Dockerfile -t cadet-evals .
```

## Firecracker

Use a Linux x86-64 host with KVM, the Firecracker binary, a compatible uncompressed guest kernel and ext4 tools. Run as an unprivileged user with KVM access. Export the image once, using an empty scratch directory. The runner copies the disk for each trial. Allow space for the disk and its private copy.

```sh
work=$(mktemp -d)
container=$(docker create cadet-evals)
docker export "$container" | tar -xf - -C "$work"
docker rm "$container"
mkfs.ext4 -d "$work" -F cadet-evals.ext4 16G
export FIRECRACKER_KERNEL=/path/to/vmlinux
export FIRECRACKER_ROOTFS="$PWD/cadet-evals.ext4"
evals run --world firecracker
```

The VM has no network. A second 32 MiB disk carries one base64-encoded scenario in and one JSON record out. The host discards both temporary disks after exit.

## Baseten

This option sends the scenario to Baseten and uses billable sandbox resources. Use the authenticated Baseten CLI, a workspace with at least 8192 MiB available per sandbox, and a registry accessible to Baseten. Only publish an image you are authorized to share. Set `IMAGE` to the registry tag.

```sh
docker tag cadet-evals "$IMAGE"
docker push "$IMAGE"
baseten sandbox image push --name cadet-evals --registry-image "$IMAGE" --wait
evals run --world baseten
```

The runner requests deletion after each trial, including on execution errors. If the host is interrupted, check the Baseten dashboard for leftover sandboxes.
