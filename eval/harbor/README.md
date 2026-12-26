# Harbor tasks and anyeval job templates

This directory packages three pi-amnesia evaluations as Harbor tasks plus `anyeval` job files:

- `tasks/multi-session-archive/`: Session 1 inspects five production services with
  `inspect-service`; `between_sessions` removes `inspect-service` before Session 2 starts,
  and Session 2 asks for five project files without repeating the discovered conventions.
  The verifier checks those files deterministically.
- `tasks/arrival-compression/`: five differently sized `diag-tool` outputs bury diagnostics
  or an anomaly. The verifier checks `reports/incident-audit.json` against those findings.
- `tasks/messy-long-session/`: a single autonomous session walks through 14 one-way
  `ci-replay next` stages (~45 KB each, ~159k tokens total) with buried release artifacts,
  incident excerpts, policy revisions, and retractions, then writes
  `reports/release-readiness.json`. Ships 4 arms (`plain`, `amnesia-default`,
  `amnesia-tuned`, and `amnesia-compress-only`) using asymmetric pricing
  (`deepseek-v4-pro` foreground + `deepseek-v4.1-flash` memory worker).

Each task starts `FROM eval-plain:latest` so the `plain` arm has no `pi-amnesia` files on
disk. The `amnesia` arms mount the built `dist/index.ts` read-only at
`/opt/pi-amnesia/index.ts` via `compose.amnesia.yaml` and load it with
`extensions: [/opt/pi-amnesia/index.ts]`.

Each task has `solution/` for the offline Docker self-check and `tests/grade.mjs` as the
verifier entrypoint called by `tests/test.sh`.

## Build `dist/index.ts` (and optional `eval-pi-amnesia:latest`)

1. Ensure the base `eval-plain` image exists (or let `anyeval.run` build it automatically; `eval/img/Dockerfile.plain` lives in the sibling `anyeval` checkout):

```bash
# Run from the sibling anyeval checkout
docker build -t eval-plain -f eval/img/Dockerfile.plain eval/img
```

2. From the `pi-amnesia` repository root, build `dist/index.ts`:

```bash
npm run build
```

`eval/img/Dockerfile.amnesia` is also available if you want a standalone image with
`/opt/pi-amnesia/index.ts` baked in (run from the `pi-amnesia` repository root so `COPY dist/index.ts` resolves):

```bash
docker build -t eval-pi-amnesia:latest -f eval/img/Dockerfile.amnesia .
```

## Offline Docker verifier self-checks

Run from the `pi-amnesia` repository root. The solution mount must print `1` and the empty
container (no `/app` mount) must print `0`:

```bash
for TASK in multi-session-archive arrival-compression messy-long-session; do
  docker run --rm \
    -v "$PWD/eval/harbor/tasks/$TASK/solution:/app" \
    -v "$PWD/eval/harbor/tasks/$TASK/tests:/tests:ro" \
    eval-plain bash -c 'bash /tests/test.sh; cat /logs/verifier/reward.txt'
  docker run --rm \
    -v "$PWD/eval/harbor/tasks/$TASK/tests:/tests:ro" \
    eval-plain bash -c 'bash /tests/test.sh; cat /logs/verifier/reward.txt'
done
```

The verifier writes flat numeric metrics (`reward`, `passed`, `total`) to
`/logs/verifier/reward.json` and the per-check breakdown to `/logs/verifier/details.json`.

## Run `anyeval` and compare with MLflow

The job files use the `anyeval` example format (inline `sessions` for the multi-turn tasks,
and a single autonomous session for `messy-long-session`; no `sessions_file` in the task
containers). `extra_docker_compose` and the relative `jobs_dir` assume commands run from the
`anyeval` checkout with `pi-amnesia` checked out beside it.

Start MLflow in one terminal:

```bash
uvx mlflow server --host 127.0.0.1 --port 5055 \
  --allowed-hosts 'localhost:*,127.0.0.1:*,host.docker.internal:*'
```

Set the trace, key-proxy, and extension bundle exports in a second terminal from the
`anyeval` checkout, then run each arm and compare the two job folders:

```bash
export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:5055
export OTEL_EXPORTER_OTLP_HEADERS=x-mlflow-experiment-id=0
export ANYEVAL_DIR="$PWD"
export ANYEVAL_KEY_FILE="$HOME/.anyeval-key"
export ANYEVAL_UPSTREAM=https://api.commandcode.ai/provider
export PI_AMNESIA_DIST="$PWD/../pi-amnesia/dist/index.ts"

.venv/bin/python -m anyeval.run ../pi-amnesia/eval/harbor/jobs/multi-session-archive-plain.yaml
.venv/bin/python -m anyeval.run ../pi-amnesia/eval/harbor/jobs/multi-session-archive-amnesia.yaml
.venv/bin/python -m anyeval.compare \
  jobs/pi-amnesia/multi-session-archive-plain \
  jobs/pi-amnesia/multi-session-archive-amnesia

.venv/bin/python -m anyeval.run ../pi-amnesia/eval/harbor/jobs/arrival-compression-plain.yaml
.venv/bin/python -m anyeval.run ../pi-amnesia/eval/harbor/jobs/arrival-compression-amnesia.yaml
.venv/bin/python -m anyeval.compare \
  jobs/pi-amnesia/arrival-compression-plain \
  jobs/pi-amnesia/arrival-compression-amnesia

for ARM in plain amnesia-default amnesia-tuned amnesia-compress-only; do
  .venv/bin/python -m anyeval.run "../pi-amnesia/eval/harbor/jobs/messy-long-session-${ARM}.yaml"
done
.venv/bin/python -m anyeval.compare \
  jobs/pi-amnesia/messy-long-session-plain \
  jobs/pi-amnesia/messy-long-session-amnesia-default \
  jobs/pi-amnesia/messy-long-session-amnesia-tuned \
  jobs/pi-amnesia/messy-long-session-amnesia-compress-only
```

Job outputs land under the anyeval checkout's `jobs/pi-amnesia/` folder and are not committed
to pi-amnesia.
