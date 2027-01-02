# Releasing

A release is a version commit, a tag, a staged upload made by CI, and an approval made by
a person. Nothing on a developer's machine holds an npm credential, and no long-lived npm
token exists for this package.

## The flow

1. On a branch, set the version: `npm version <x.y.z> --no-git-tag-version`, and the three
   version lines (`README.md` status, `docs/README.md`, `docs/extending.md`). Commit as
   `<x.y.z>: <what ships>` and merge it.
   Before merging, see that the `Test` and `Model` checks are green on the pull request.
   `Test` runs both suites (`npm test`, and the ledger service's). `Model` runs the formal
   model and reads the ledgers in `model/fixtures` against it; see
   [The formal model](model.md). Neither can tell whether the controller still matches
   the model: if anything since the last release touched routing, the guards, claims or
   the ledger, a person checks that the model was changed with it.
2. Tag the version commit and push the tag: `git tag v<x.y.z> <commit> && git push origin v<x.y.z>`.
3. The push runs `.github/workflows/release.yml`, in two jobs. The first runs the formal
   model on the tagged commit. The second waits for it, then checks the tag against
   `package.json`, installs with no dependency scripts, builds, runs the suite, and runs
   `npm stage publish`. The version is now staged: uploaded, and not public. If the model
   fails, nothing is staged.
4. A maintainer reviews the staged version on npmjs.com (the package's **Staged Packages**
   tab, or `npm stage view <stage-id>` and `npm stage download <stage-id>`) and approves it
   there or with `npm stage approve <stage-id>`. Either way npm asks for 2FA. Approval is
   the publish.

To stage a tag that already exists, run the workflow by hand:
`gh workflow run release.yml -f tag=v<x.y.z>`.

A run that fails before `npm stage publish` has uploaded nothing. Fix the cause and run it
again, or cut the next patch version; do not move a pushed tag.

## One-time setup on npmjs.com

These are account and package settings. They are made by a person, signed in, with 2FA:
npm no longer lets a token change them.

1. **2FA on the maintainer's account.** Staged versions cannot be approved without it.
2. **Trusted publisher.** Package `percheron` → Settings → Trusted publishing → Add trusted
   publisher → GitHub Actions:

   | Field | Value |
   |---|---|
   | Organization or user | `milehimikey` |
   | Repository | `percheron` |
   | Workflow filename | `release.yml` |
   | Environment name | leave empty |
   | Allowed actions | `npm stage publish` only. Leave **Allow `npm publish`** and **Allow npm dist-tag** off |

   Every field is case-sensitive, and npm does not check them when you save: a mistake
   shows only as a failed run. A new trusted publisher must complete a first successful
   run within two days or it expires and has to be deleted and added again, so add it
   when a tag is ready to stage.
3. **Publishing access.** Package → Settings → Publishing access → **Require two-factor
   authentication and disallow tokens**. Do this after the first staged release has gone
   through: it turns off token publishing for the package and leaves the trusted publisher
   working.
4. **Tokens.** Revoke any npm token that could publish this package. None is needed.

## What each part is for

| Part | What it stops |
|---|---|
| Trusted publishing (OIDC) | A stolen long-lived token. The workflow's credential is minted per run and lasts minutes. |
| Stage only, approval with 2FA | A compromised workflow or a pushed tag publishing by itself. A person sees every version before it is public. |
| "Disallow tokens" | Any token, old or new, publishing around the workflow. |
| Actions pinned to a commit | A moved action tag changing what builds the release. |
| No cache, pinned npm, `--ignore-scripts` | A poisoned cache, an unexpected npm, or a dependency's install script running in the job that holds the OIDC permission. |
| Tag checked against `package.json`, version tags only | Staging a branch, or a tag that does not say what it contains. |
| The `model` job before `stage` | Staging a commit on which a property of the formal model broke. It is a job of its own, with no permission but to read, so the job that can stage on npm does not download and run a jar. Only `stage` is given the OIDC permission. |
| Provenance | Automatic under trusted publishing: each version carries an attestation of the commit and workflow that built it. |

npm's own notes: the [July 2026 changelog](https://github.blog/changelog/2026-07-08-npm-install-time-security-and-gat-bypass2fa-deprecation/),
[trusted publishers](https://docs.npmjs.com/trusted-publishers) and
[staged publishing](https://docs.npmjs.com/staged-publishing). The dates in the first one
matter here only as background: tokens that bypass 2FA lost account and package
management in August 2026 and are due to lose direct publishing around January 2027.
This package uses neither.

## Installing percheron under npm 12

npm 12 runs no dependency install scripts and resolves no git or remote-URL dependencies
unless a project allows them. percheron needs none of the three: its dependencies have no
install scripts (`npm approve-scripts --allow-scripts-pending` reports nothing to review)
and all come from the registry.
