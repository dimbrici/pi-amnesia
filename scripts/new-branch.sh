#!/bin/sh
# Validate the feature branch before git creates it.
set -eu

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
    echo "usage: npm run branch -- <type>/<slug> [base-ref]" >&2
    exit 2
fi

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
"$script_dir/../.github/scripts/check-branch-name.sh" "$1"
git switch -c "$1" "${2:-origin/main}"
