#!/bin/sh
# Flowtils owns branch validation and creation; this only adapts npm arguments.
set -eu
if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
    echo "usage: npm run branch -- <type>/<slug> [base-ref]" >&2
    exit 2
fi
export FLOWTILS_BRANCH_NAME="$1" FLOWTILS_BRANCH_BASE="${2:-origin/main}"
exec pre-commit run new-branch --hook-stage manual --all-files
