# Dev release hatch and chat QA

Run these checks against one published dev release. Keep the results and screenshots in the release report. Use a fresh assistant and conversation for each check.

## Prepare

- [ ] Record the release tag, commit, Linux architecture, model and provider. Use a disposable dev account and clean Linux profiles so an existing login, assistant or default model cannot mask a problem.
- [ ] Set `VERSION` to the release tag without the leading `v`. With Bun and npm on PATH, run `npm install -g "mycadet@$VERSION"`. Check that `cadet-dev --version` matches. Avoid the moving `dev` tag when retesting a particular release.
- [ ] Download `mycadet-linux-x64.AppImage` from the same release and run `chmod +x mycadet-linux-x64.AppImage`. Compare `sha256sum mycadet-linux-x64.AppImage` with the release digest. If FUSE is unavailable, run `./mycadet-linux-x64.AppImage --appimage-extract` and launch `./squashfs-root/AppRun`. Record which launch method you used.
- [ ] Verify the QA model can answer a short prompt independently. Have its credentials or local endpoint and model ID ready. Keep credentials, login codes and pairing links out of evidence.

## CLI

- [ ] **Local**. Run `cadet-dev hatch --remote local --name qa-local`. Choose a working provider when prompted or supply its API key through the environment before hatching. Check that startup reaches ready and `cadet-dev ps` lists the new local assistant. Run both messages below.
- [ ] **Dev cloud**. In a clean profile, run `cadet-dev login`, approve the dev login, and verify the QA account with `cadet-dev whoami`. Run `cadet-dev hatch --remote cloud --name qa-dev`. Verify the new cloud assistant in `cadet-dev ps` and run both messages against it.

## Linux desktop

- [ ] **Local**. Launch `./mycadet-linux-x64.AppImage` in a clean profile. Choose **Continue without account**, **Local**, then **Continue**. Select the provider and enter its settings. For **OpenAI-compatible**, enter the base URL including `/v1` and the model ID.
- [ ] Follow setup through **Waking up** into the new chat. Check that the selected provider and model carried over. Send both messages in the app before changing any settings.
- [ ] **Dev cloud**. Launch the same AppImage in a second clean profile. Log in to Cadet Cloud with the dev QA account. Select **Cadet Cloud** under Hosting, finish setup, and verify the new assistant is cloud-hosted. Send both messages in the app. If login or cloud hosting is unavailable, capture that screen and stop this case. Connecting to an existing assistant does not test hatching.

## Two messages per assistant

Use the same thread for both turns. On the CLI, replace `<name>` with the assistant from that hatch. In the desktop app, type the quoted prompts in the composer.

On the CLI, `Message accepted` only confirms queueing. Run `cadet-dev exec <name> -- assistant conversations list` to find the thread, then `cadet-dev exec <name> -- assistant conversations export <conversation-id>` to read the reply. Wait for a complete response before sending the next prompt. Sending too early can interrupt the first turn.

1. [ ] `cadet-dev message <name> --conversation-key qa-first "Hi, I'm Alex. Our project is called Copper Kite. Suggest one short kickoff task."`
2. [ ] Wait for the reply to finish. Check that it offers a relevant, concise task without requiring extra setup or claiming to have acted.
3. [ ] `cadet-dev message <name> --conversation-key qa-first "What was the project called? Turn that task into a short checklist."`
4. [ ] Check that the reply recalls Copper Kite and builds on the same task. Look for lost context, duplicate messages, raw tool output, errors and a stuck typing indicator.

## If the first message fails

- [ ] Capture the exact error and check which provider the assistant received with `cadet-dev exec <name> -- assistant inference providers list` and `cadet-dev exec <name> -- assistant inference profiles list`. Compare the active profile with the selection made during setup.
- [ ] Reproduce in a fresh profile with a known working endpoint. If you change provider settings after hatch, retry both messages in a new thread and report that run separately.

## Wrap up

- [ ] Record time to ready and each reply, plus the first failing step and any workaround. Report fresh setup and recovery separately.
- [ ] Confirm the names and IDs of disposable assistants in `cadet-dev ps` before using `cadet-dev retire <name>` to clean them up. Close the app and stop any temporary model server.
