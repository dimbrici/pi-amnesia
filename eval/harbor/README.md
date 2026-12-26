# Harbor tasks and anyeval job templates

This directory packages two pi-amnesia evaluations as Harbor tasks plus inline-session
`anyeval` job files:

- `tasks/multi-session-archive/`: Session 1 inspects five production services with
  `inspect-service`; Session 2 asks for five project files without repeating the discovered
  conventions. The verifier checks those files deterministically.
- `tasks/arrival-compression/`: five differently sized `diag-tool` outputs bury diagnostics
  or an anomaly. The verifier checks `reports/incident-audit.json` against those findings.

Each task has `solution/` for the offline Docker self-check and `tests/grade.mjs` as the
verifier entrypoint called by `tests/test.sh`.

## Build `eval-pi-amnesia:latest`

`eval/img/Dockerfile.amnesia` adds the built pi-amnesia extension to `eval-plain:latest`.

1. Build the base image from an anyeval checkout, if it is not present yet:

```bash
docker build -t eval-plain -f eval/img/Dockerfile.plain eval/img
```

2. From the pi-amnesia repository root, build `dist/index.ts` and the harness image:

```bash
npm run build
docker build -f eval/img/Dockerfile.amnesia -t eval-pi-amnesia:latest .
```

The extension is copied to `/opt/pi-amnesia/index.ts`. The `plain` job arms do not load it;
the `amnesia` arms load it with `extensions: [/opt/pi-amnesia/index.ts]`.

## Offline Docker verifier self-checks

Run from the pi-amnesia repository root. The solution mount must print `1` and the empty
container (no `/app` mount) must print `0`:

```bash
for TASK in multi-session-archive arrival-compression; do
  docker run --rm \
    -v "$PWD/eval/harbor/tasks/$TASK/solution:/app" \
    -v "$PWD/eval/harbor/tasks/$TASK/tests:/tests:ro" \
    eval-pi-amnesia bash -c 'bash /tests/test.sh; cat /logs/verifier/reward.txt'
  docker run --rm \
    -v "$PWD/eval/harbor/tasks/$TASK/tests:/tests:ro" \
    eval-pi-amnesia bash -c 'bash /tests/test.sh; cat /logs/verifier/reward.txt'
done
```

The verifier also writes `/logs/verifier/reward.json` with the per-check details.

## Run `anyeval` and compare with MLflow

The job files use the `anyeval` example format and inline `sessions` (no `sessions_file` in
the task containers). `extra_docker_compose: [eval/proxy/compose.yaml]` and the relative
`jobs_dir` assume commands run from the anyeval checkout. The `tasks[].path` entries assume
`pi-amnesia` and `anyeval` are sibling checkouts; point them at your pi-amnesia task folder
if your layout differs.

Start MLflow in one terminal:

```bash
uvx mlflow server --host 127.0.0.1 --port 5055 \
  --allowed-hosts 'localhost:*,127.0.0.1:*,host.docker.internal:*'
```

Set the trace and key-proxy exports in a second terminal from the anyeval checkout, then run
each arm and compare the two job folders:

```bash
export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:5055
export OTEL_EXPORTER_OTLP_HEADERS=x-mlflow-experiment-id=0
export ANYEVAL_DIR="$PWD"
export ANYEVAL_KEY_FILE="$HOME/.anyeval-key"
export ANYEVAL_UPSTREAM=https://api.commandcode.ai/provider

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
```

Job outputs land under the anyeval checkout's `jobs/pi-amnesia/` folder and are not committed
to pi-amnesia.
