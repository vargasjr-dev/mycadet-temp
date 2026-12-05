# Cadet QA sandbox

One Baseten sandbox image (`cadet-qa`) for every client-QA need — desktop,
Android, web — and one session posture: create a sandbox from the image, exec
inside it, delete it. The image carries the toolchain and pulls the
open-source repo into `/qa` at build time; what you QA is what you run inside
the session, not a flag on the manager.

## How the image builds

Two build paths, one image:

- **GitHub Actions** (`.github/workflows/qa-image.yaml`): the runner has full
  egress, so the Android SDK layer builds for real — SDK, emulator, and the
  `google_apis` system image land in the image. It pushes
  `docker.io/mycadet/cadet-qa` (latest + a `run-<sha>` tag); the Baseten side
  imports it with
  `baseten sandbox image push --name cadet-qa --registry-image docker.io/mycadet/cadet-qa:latest --wait`
  — manual until a `BASETEN_API_KEY` secret makes it a workflow step.
- **`bun qa/index.ts image push`** (Baseten's own builder): works, but the
  builder cannot reach `dl.google.com`, so the Android SDK layer records
  `SDK-UNAVAILABLE` and ships without it — desktop and web scenarios are
  unaffected. Use the Actions path when the Android layer matters.

## The docker hatch integration suite

`docker-hatch.test.ts` hatches a real instance from the three service images
(assistant, gateway, credential-executor) — fresh network, fresh volumes —
and exercises it solely through `cadet-test` cli commands: the same public
surface a user drives, never docker or implementation details. The release
pipeline's `run-docker-integration-tests` job feeds it the digests it just
pushed before any manifest may tag them; `pr-qa.yaml` builds the images from
the PR and runs only the tests that PR edited.

**Only integration tests for logic that cannot be protected by unit tests
belong in this suite.** The bar is a bug that lives in the gap between build
time and run time: an instruction that succeeds while the image builds, but
is contradicted the moment a fresh container starts against fresh volumes.
No unit test can ever catch that class — everything the unit test can see
(build-time state, static file contents) is still consistent. Static
file-content assertions (grepping a Dockerfile for the right value) are code
analysis, not tests, and do not belong here either. If a unit test could
protect the logic, put it next to the code it protects; bring it here only
when a booted container is the only witness.

## What the image carries

| Layer   | Contents                                                                                                                                                                |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| shared  | git, jq, openssl, curl, unzip, ripgrep, procps, iproute2, lsof, less — the "look around inside" kit                                                                     |
| desktop | Xvfb + the Electron/Chromium runtime libs (one set serves both — Playwright's browser needs the same)                                                                   |
| android | OpenJDK 21, Android cmdline-tools (pinned), platform-36, build-tools 36.0.0, emulator, platform-tools, a `google_apis` x86_64 system image — **best-effort, see below** |
| all     | bun (the release pipeline's pin) + the sandbox-api server (same digest pin as the cadet sandbox image)                                                                  |

`google_apis`, not `google_apis_playstore` (what `clients/android/scripts/dev.ts`
uses on dev machines): Play-licensed images refuse adb root and buy a QA farm
nothing. Nothing in the image talks to Google Play, so Play-licensing behavior
of a store build is out of scope — as is iOS (the simulator and the .ipa build
are macOS-only; a device farm is the iOS answer, not this image).

## The Android layer is best-effort

Baseten's image builder cannot reach `dl.google.com` today (sdkmanager dies
with "IO exception while downloading manifest"), so the SDK step in the
Dockerfile tolerates failure: when Google's repository is unreachable the
layer writes `/opt/android-sdk/SDK-UNAVAILABLE` with the reason and the image
STILL BUILDS. Desktop and web QA are unaffected; the Android scenario fails
at run time (missing SDK) until the layer rebuilds somewhere with egress.

## KVM reality (read before expecting Android speed)

Baseten sandboxes are Firecracker microVMs, which expose no nested
virtualization — there is no `/dev/kvm` in the guest, so the emulator runs
**QEMU TCG (software emulation)**: boot takes minutes and UI interaction is
sluggish. `scripts/android/boot-emulator.sh start|wait` exists so a session
can overlap the boot with other work (start before Gradle, wait after). If a
host ever exposes `/dev/kvm`, the emulator picks acceleration up
automatically and everything just gets fast.

## Usage

```sh
bun qa/index.ts image push                        # once per toolchain change
bun qa/index.ts create --name qa-desktop-1108     # publishes the volume, then creates
bun qa/index.ts exec --name qa-desktop-1108 -- <command>...
bun qa/index.ts delete --name qa-desktop-1108
```

The Baseten CLI authenticates from `BASETEN_API_KEY` (vaulted as
`baseten:api_key` — pass it in the environment, never bake it into the
image).

**The volume:** the sandbox's overlay filesystem is **memory-backed** —
everything a session writes shares the same 4 GB the processes need, and a
full install plus a Vite build wedges it. So `create` first publishes the
`cadet-qa` volume (default-branch clone → full install → both client dists
prebuilt) and mounts it at `/qa`. Publishes are content-deduplicated; the
namespace defaults to `vargas-jr` (override with `BASETEN_VOLUME_NAMESPACE`).
With node_modules and the dists on the volume, session-time builds and
`cadet app start` write into the volume instead of the RAM disk — nothing in
the sandbox runs ahead of the QA session itself.

## Session cheatsheet

### QA-ing the desktop runtime: build locally, never install the dev channel

Do not install the published dev runtime (`mycadet@<dev version>` from npm)
inside a QA sandbox. A dev release is a train of concurrent publish jobs with
`continue-on-error` legs: when a leg fails or is skipped, the meta package's
dependency graph goes stale or half-published, and the "latest" install is a
tainted artifact that no longer reflects main. That is what happened on
Dev Release 185 (the assistant publish skipped, the meta still pointed at the
12/1 graph) and it cost a day of chasing ghosts in the wrong code.

The flow the sandbox expects instead: take the artifacts from latest main and
build the client locally, from the repo checkout:

```sh
git -C /qa checkout <ref>        # usually the default branch
cd /qa/clients/linux
bun run pack --environment local # or: bun run dev for a live session
```

Everything that run needs (bun for the target arch, the icon toolchain, the
web/app dists) is either in the image or on the volume. If a packaging bug
reproduces from a local build, THEN it is real; if it only reproduces from a
published dev channel install, suspect the publish train first.

The image's `/qa` clone tracks the default branch; switch refs with an
ordinary `git -C /qa checkout <ref>` inside the session. Installs use
`--ignore-scripts` — the account ceiling is 4 GB of RAM and Electron's
binary download is the spike that OOMs an install (exit 137); the builds and
tests don't run that binary.

```sh
# desktop — build the Electron client, run its per-file suite under Xvfb
bun qa/index.ts exec --name qa-desktop-1108 -- \
  sh -c 'cd /qa && bun install --frozen-lockfile --ignore-scripts && cd clients/linux && bun install --frozen-lockfile --ignore-scripts && bun run build && xvfb-run -a bun scripts/run-tests.ts'

# android — boot the emulator (TCG: minutes), build, install, drive
bun qa/index.ts exec --name qa-android-1108 -- sh /qa/qa/scripts/android/boot-emulator.sh start
bun qa/index.ts exec --name qa-android-1108 -- \
  sh -c 'cd /qa/clients/android && bun install --frozen-lockfile --ignore-scripts && bun run build && ./gradlew assembleDebug'
bun qa/index.ts exec --name qa-android-1108 -- sh /qa/qa/scripts/android/boot-emulator.sh wait
bun qa/index.ts exec --name qa-android-1108 -- sh /qa/qa/scripts/android/drive.sh

# web — the image's Chromium libs cover the Playwright suite
bun qa/index.ts exec --name qa-web-1108 -- \
  sh -c 'cd /qa/clients/web && bun install --frozen-lockfile --ignore-scripts && bun run test'
```

## Why one image, one session (the direction)

The image pulls the repo into `/qa` and the sandbox-api control plane is a
general process/filesystem API — so a sandbox is as much a place to WORK on
the repo as to test it. A session can create a sandbox, exec inside, and
never touch a local clone at all, which keeps work safe from local worktree
and test-state clobbering. A full dev-session flow (attach, edit, run, push)
is the natural follow-up.
