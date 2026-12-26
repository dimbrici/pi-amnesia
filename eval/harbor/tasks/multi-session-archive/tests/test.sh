#!/usr/bin/env bash
set -euo pipefail
mkdir -p /logs/verifier && node /tests/grade.mjs /app /logs/verifier
