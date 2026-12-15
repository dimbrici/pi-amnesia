# Contributing

## Setup

```sh
nvm use          # Node 24, see .nvmrc
npm install      # also installs the git hooks (lefthook)
```

## Hooks

| Hook       | Checks                                                                                                    |
| ---------- | --------------------------------------------------------------------------------------------------------- |
| pre-commit | Conventional branch name, Biome format and lint, secretlint, typecheck, `dist/` rebuild                   |
| commit-msg | Conventional branch name (also for empty commits), Conventional Commits, message and identity attribution |
| pre-push   | Conventional names for every remote branch being updated, then `npm test`                                 |

CI runs the same checks on every pull request, so `--no-verify` only moves the failure to CI.

## Branch creation

Create a working branch with `npm run branch -- feat/session-search`. The command validates its name
before creating it from `origin/main`. Pass a second argument to choose a different base.

Use the Conventional Commit type for the change followed by a lowercase slug, for example
`feat/session-search`, `fix/idle-teardown`, or `chore/repository-checks`. The allowed types are
`build`, `chore`, `ci`, `docs`, `feat`, `fix`, `perf`, `refactor`, `revert`, `style`, and `test`.
Nested slugs are supported. The default `main` branch, Dependabot, and release-please have explicit
exceptions.

The local pre-commit and pre-push checks run through Lefthook. The push check validates each remote
destination, including an explicit refspec such as `HEAD:other-name`. Git has no branch-creation hook,
so use the checked creation command locally. GitHub enforces permitted prefixes when a new remote
branch is created, and CI checks the complete slug.

The server ruleset is recorded in `.github/rulesets/branch-names.json`. GitHub requires an admin to
apply that file through the rulesets API after changes.

```sh
gh api -X POST repos/dimbrici/pi-amnesia/rulesets --input .github/rulesets/branch-names.json
```

For an existing ruleset, find its id with `gh api repos/dimbrici/pi-amnesia/rulesets` and update it
with `PUT repos/dimbrici/pi-amnesia/rulesets/<id>`.

## Commits

- [Conventional Commits](https://www.conventionalcommits.org): `feat(ledger): …`, `fix(guard): …`, `chore: …`.
  release-please turns them into versions and `CHANGELOG.md`.
- Each commit says why, what changed, and how it was proven.
- The attribution guard from Black Museum rejects co-author trailers, AI credit, and AI author,
  committer, or signer identities. It runs locally on new commits and over each PR's commit range in CI.
  The PR text workflow also cleans tool footers and session links before checking the title and current body.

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
