# Contributing

## Setup

```sh
nvm use
python3 -m pip install pre-commit==4.6.0
npm install
```

Contributor installs import the pinned Flowtils hook set and replace the old hooks.
Production Pi installs omit dev dependencies and skip contributor hooks.

## Shared safeguards

Flowtils owns branch naming, commit attribution, and PR text checks. This repository
pins the same commit in `.pre-commit-config.yaml` and `.github/workflows/pr-text.yml`.
Update both pins together. Shared scripts and their tests belong in Flowtils.
Dependabot checks both GitHub Actions and pre-commit revisions weekly. Its updates
may arrive as separate PRs; keep the two Flowtils pins aligned when merging them.

Create a branch with `npm run branch -- feat/session-search`. The optional second
argument selects a base instead of origin/main. The wrapper delegates validation
and creation to Flowtils. Branches use a Conventional Commit type and lowercase slug.

The imported installer checks every remote destination before invoking pre-commit,
including multi-ref pushes and explicit refspecs. The branch guard also runs on
empty commits. GitHub's active branch-creation ruleset uses the template maintained
in Flowtils; local Git creation checks require the checked branch command.

Run `npm run check:commits` to check a local commit range. Commit messages and PR
titles use Conventional Commits. Shared attribution checks reject co-author
trailers, AI credit, and attributed author/committer identities. Local range checks
also inspect signer identities. CI imports Flowtils' PR text workflow with body
cleanup enabled.

## Project checks

Local hooks retain Biome, secretlint, typecheck, commitlint, and the application
tests. When a pre-commit check changes a file, review and stage its changes
before retrying the commit. `dist/` is git-ignored; CI verifies `npm run build`
on pull requests and publishes the prebuilt bundle to the `build/dist` branch on
pushes to `main`.

```sh
pre-commit run --all-files
pre-commit run --all-files --hook-stage pre-push
```

## Quality gates

Code follows [ub-mode](https://github.com/unclebob/ub-mode): make it work, make it right, practice.
"Make it right" uses Uncle Bob's tools, run from the repository root:

- [crapper](https://github.com/unclebob/crapper): every function under CRAP 10.
  Flat-predicate exceptions at 100% coverage: `isMemoryDetails`, `isErrorSignal`, `isIdOrTimeKey`.
- [dryer](https://github.com/unclebob/dryer): no duplication at similarity 0.8 or above.
- [mutator](https://github.com/unclebob/mutator) (needs `../crapper` next to it): kill survivors, delete dead code.

They write snapshots to `.metrics/` (ignored by git). The UML viewer colours modules by them.

## Releases

Merging to `main` updates the release-please pull request. Merging that pull request tags the version and creates
the GitHub release.
