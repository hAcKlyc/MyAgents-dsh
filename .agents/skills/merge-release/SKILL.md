---
name: merge-release
description: Merge a reviewed MyAgents-dsh PR, prepare a versioned release, or publish it through the tag workflow. Use for explicit merge, release preflight, tag, or publish requests.
---

# Merge and release MyAgents-dsh

For preflight only, stop after local validation. For merge only, stop after merging the reviewed PR. When the requested release version is already on `main`, verify its source and start at Publish. Pushing a release tag requires explicit release authorization.

1. **Prepare.** Check `origin/main`, the intended diff, and the existing tags and Releases. For a new version, run `npm version <version> --no-git-tag-version --ignore-scripts` and add `release-notes/v<version>.md` with `# MyAgents-dsh <version>` as its first line. Follow the [artifact guide](../../../specs/tech_docs/assurance/verification-artifacts-and-handoff.md#5-code-and-builder-ownership) to rebuild the pinned artifact, verify its package inventory, update the accepted digests, and regenerate protocol then profile. Run `RELEASE_PREFLIGHT=true node scripts/verify-release-tag.mjs` for a local version and notes check.
2. **Merge.** Open or update the PR to `main`, resolve review findings, and wait for `foundation-ci` on the current revision. That run satisfies the repository gate in `AGENTS.md`. Merge the checked revision, fetch `origin/main`, and confirm the merged source tree matches the tree CI checked.
3. **Publish.** Confirm that `v<version>` is unused and has no Release. Use a clean checkout of the exact merged `origin/main` revision. Create the tag, verify it with `scripts/verify-release-tag.mjs`, and push it. Watch `.github/workflows/release.yml` through publication. Confirm the public Release, its nine assets and generated upstream provenance. Report the version, commit, CI outcome and Release URL. Update a MyAgents client binding only after confirming the Release, when requested.

Use the tag workflow for the four native builds and publishing. For a transient failure, wait for the run to finish and rerun only the failed jobs. Other recovery paths are in the [artifact guide](../../../specs/tech_docs/assurance/verification-artifacts-and-handoff.md#5-code-and-builder-ownership). Keep published tags and assets immutable.
