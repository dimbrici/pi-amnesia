#!/bin/sh
# Git supplies every proposed ref update to pre-push on stdin.
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
while read -r local_ref local_sha remote_ref remote_sha; do
    case "$local_ref" in "(delete)") continue ;; esac
    case "$remote_ref" in
        refs/heads/*) "$script_dir/check-branch-name.sh" "$remote_ref" ;;
    esac
done
