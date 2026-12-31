# Production releases

Dispatch **Prepare release branch** on main as the release owner. Patch, minor and major releases use the dispatched commit. Cadet Ops creates a new branch, which triggers **Release**. After success, **Merge release** opens a PR and requests GitHub auto-merge. **Approve release** uses V2J2 to review the exact commit. Both workflows independently reproduce the bump from the parent on main and check the branch, published stable tag and release run.

A hotfix or an unconfigured installation produces a bundle for manual review and push. Follow the run summary. For hotfixes, cherry-pick the fixes and handle release and merge-back manually. If automation stops after publication, inspect the existing PR or use the compare link in the release summary. Do not republish.

## One-time setup

Install two separate private organization apps on this repository. Configure [workload federation](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/workload-federation-in-github-apps) for these exact files under `.github/workflows/` on **main** only.

| App | File | Event | Token permissions |
| --- | --- | --- | --- |
| Cadet Ops | create-release-branch.yaml | workflow_dispatch | Contents write |
| Cadet Ops | merge-release.yaml | workflow_run | Contents write, pull requests write |
| V2J2 | approve-release.yaml | workflow_run | Pull requests write |

Review other trust policies, installations and private keys first. An app's full permissions can be requested by any trusted workload. Keep the two trust lists separate. Neither app needs a main bypass.

In vargasjr.dev Terraform bootstrap, configure `cadet_release_apps` with the numeric Cadet Ops App ID, its distinct bot user ID and both client IDs. Confirm the plan only grants the integration a creation exception for release branches. Verify the first run records the V2J2 review and GitHub enforces the usual main protections. Only required checks gate auto-merge.
