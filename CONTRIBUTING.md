# Contributing

## Setup

```sh
nvm use          # Node 24, see .nvmrc
npm install      # also installs the git hooks (lefthook)
```

## Hooks

| Hook       | Checks                                                                                              |
| ---------- | --------------------------------------------------------------------------------------------------- |
| pre-commit | Biome format and lint on staged files (fixes are re-staged), secretlint, typecheck, `dist/` rebuild |
| commit-msg | Conventional Commits (commitlint), no AI attribution                                                |
| pre-push   | `npm test`                                                                                          |

CI runs the same checks on every pull request, so `--no-verify` only moves the failure to CI.

## Commits

- [Conventional Commits](https://www.conventionalcommits.org): `feat(ledger): …`, `fix(guard): …`, `chore: …`.
  release-please turns them into versions and `CHANGELOG.md`.
- Each commit says why, what changed, and how it was proven.
- No AI attribution: no `Co-authored-by`, `Signed-off-by` or `Generated with` lines naming an AI tool, and no AI
  session links. `scripts/check-ai-attribution.mjs` enforces this in the commit-msg hook and in CI. The same rule holds
  for pull request descriptions: the `PR description` workflow removes such lines after every write.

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
