#!/bin/sh
# Reject branch names that do not start with a Conventional Commit type, so a branch
# says what kind of change it carries (feat/..., fix/...) and agent-chosen names such
# as claude/project-thread-xxxx never reach the repository.
#
# Allowed:
#   <type>/<slug>     type is build, chore, ci, docs, feat, fix, perf, refactor,
#                     revert, style or test; slug is lowercase letters, digits, dots,
#                     underscores and hyphens, starting with a letter or digit, and
#                     may nest with single slashes (feat/skills/slice-4)
#   main              the default branch; pushing to it is guarded elsewhere
#   dependabot/...    Dependabot's update branches
#   release-please--...  release-please's release PR branch
#
# The same rule is applied three times: this script at the pre-commit and pre-push
# stages, the pull-request check in CI, and a repository ruleset that refuses to
# create any other branch on GitHub (CONTRIBUTING.md).
#
# Modes:
#   check-branch-name.sh <name>   check one name (refs/heads/ is stripped)
#   check-branch-name.sh          pre-commit hook: at the pre-push stage, check the
#                                 remote branch being pushed to
#                                 (PRE_COMMIT_REMOTE_BRANCH); otherwise check the
#                                 current branch. A detached HEAD passes.
#
# Exit 0 when allowed, 1 when rejected, 2 on usage error.
set -eu

types='build|chore|ci|docs|feat|fix|perf|refactor|revert|style|test'
segment='[a-z0-9][a-z0-9._-]*'
pattern="^(${types})/${segment}(/${segment})*\$"

allowed() {
    case "$1" in
        main | dependabot/?* | release-please--?*) return 0 ;;
    esac
    printf '%s\n' "$1" | grep -Eq "$pattern"
}

case $# in
    0)
        if [ -n "${PRE_COMMIT_REMOTE_BRANCH:-}" ]; then
            name=$PRE_COMMIT_REMOTE_BRANCH
        elif ! name=$(git symbolic-ref --short -q HEAD); then
            exit 0
        fi
        ;;
    1) name=$1 ;;
    *)
        echo "usage: $0 [branch-name]" >&2
        exit 2
        ;;
esac
name=${name#refs/heads/}

if allowed "$name"; then
    exit 0
fi

cat >&2 <<EOF
branch-name: "$name" is not an allowed branch name.

Name the branch after the kind of change, with a Conventional Commit type:
  feat/ fix/ docs/ chore/ refactor/ test/ ci/ build/ perf/ style/ revert/
followed by a lowercase slug, for example feat/enforce-branch-names.

Rename the current branch with: git branch -m <type>/<slug>
EOF
exit 1
