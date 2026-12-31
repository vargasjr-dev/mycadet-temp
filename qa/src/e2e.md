# Dev release hatch and chat QA

Check hatch, provider routing, message delivery, persistence and retirement against one published dev release. Assess relevance, recall, instruction following and other response quality in `/evals`. Keep the results and screenshots in the release report. Use a fresh assistant and conversation for each check.

## Prepare

- [ ] Record the release tag, commit, Linux architecture, model and provider. Use a disposable dev account for cloud checks and clean Linux profiles so an existing login, assistant or default model cannot mask a problem.
- [ ] Set `VERSION` to the release tag without the leading `v`. With Bun and npm on PATH, run `npm install -g "mycadet@$VERSION"`. Check that `cadet-dev --version` matches. Avoid the moving `dev` tag when retesting a particular release.
- [ ] Download `mycadet-linux-x64.AppImage` from the same release and run `chmod +x mycadet-linux-x64.AppImage`. Compare `sha256sum mycadet-linux-x64.AppImage` with the release digest. If FUSE is unavailable, run `./mycadet-linux-x64.AppImage --appimage-extract` and launch `./squashfs-root/AppRun`. Record which launch method you used.
- [ ] Prefer a deterministic test endpoint compatible with the selected provider. Verify independently that it accepts streaming requests with tool definitions and returns a distinct text marker for each test message. If using a real provider, check connectivity and streaming only. Keep credentials, login codes and pairing links out of evidence.

## CLI

- [ ] **Local**. Run `cadet-dev hatch --remote local --name qa-local`. Choose a working provider when prompted or supply its API key through the environment before hatching. Check that startup reaches ready and `cadet-dev ps` lists the new local assistant. Verify the selected provider and active profile with the commands below. Run both messages before changing any settings.
- [ ] **Dev cloud**. In a clean profile, run `cadet-dev login`, approve the dev login, and verify the QA account with `cadet-dev whoami`. Run `cadet-dev hatch --remote cloud --name qa-dev`. Verify the new cloud assistant in `cadet-dev ps` and run both messages against it.

## Linux desktop

- [ ] **Local**. Launch `./mycadet-linux-x64.AppImage` in a clean profile. Choose **Continue without account**, **Local**, then **Continue**. Select the provider and enter its settings. For **OpenAI-compatible**, enter the base URL including `/v1` and the model ID.
- [ ] Follow setup through **Waking up** into the new chat. Check that the selected provider and model carried over. Send both messages in the app before changing any settings.
- [ ] **Dev cloud**. Launch the same AppImage in a second clean profile. Log in to Cadet Cloud with the dev QA account. Select **Cadet Cloud** under Hosting, finish setup, and verify the new assistant is cloud-hosted. Send both messages in the app. If login or cloud hosting is unavailable, capture that screen and stop this case. Connecting to an existing assistant does not test hatching.

## Two messages per assistant

Use the same thread for both turns. On the CLI, replace `<name>` with the assistant from that hatch. In the desktop app, type the quoted prompts in the composer.

On the CLI, `Message accepted` only confirms queueing. Run `cadet-dev exec <name> -- assistant conversations list` to find the thread, then `cadet-dev exec <name> -- assistant conversations export <conversation-id>` to check each completed turn. An empty assistant placeholder can appear while a turn is running.

1. [ ] `cadet-dev message <name> --conversation-key qa-first "QA message one"`
2. [ ] Wait for one complete, nonempty assistant reply before continuing. Verify that streaming ends, the typing indicator clears and the composer is usable again on desktop.
3. [ ] `cadet-dev message <name> --conversation-key qa-first "QA message two"`
4. [ ] Verify a second completed reply in the same thread. Check for errors, extra message rows, leaked protocol events or raw tool output.
5. [ ] Reopen the desktop thread or export the same CLI conversation again. Verify that both user messages and both replies persist once each in order. With a test endpoint, match each reply to its marker. With a live provider, identical text alone does not establish duplicate delivery.

## Provider and failure checks

- [ ] Run `cadet-dev exec <name> -- assistant inference providers list` and `cadet-dev exec <name> -- assistant inference profiles list`. Compare the active profile with the provider and model selected during setup.
- [ ] If a turn fails, capture the exact error and whether the provider received the request and completed the stream.
- [ ] Reproduce failures in a fresh profile with a known working endpoint. If you change provider settings after hatch, retry both messages in a new thread and report that run separately.

## Wrap up

- [ ] Record time to ready and each reply, plus the first failing step and any workaround. Report fresh setup and recovery separately.
- [ ] Close the app. Confirm each disposable assistant’s name and ID with `cadet-dev ps` before running `cadet-dev retire <name>`. Check that retirement completes without forced termination and that the assistant disappears from `cadet-dev ps`.
- [ ] If shutdown times out or reports SIGKILL, record the elapsed time and service PIDs. On Linux, capture `ps -o pid,ppid,stat,comm -p <pid>` during shutdown. A `Z` means the process exited and its parent has yet to collect the status.
- [ ] Stop any temporary provider server.
