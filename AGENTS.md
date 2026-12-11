# langfuse-lite: guide for coding agents

langfuse-lite is a local emulator of the [Langfuse](https://langfuse.com)
server for development, CI and coding agent sandboxes. It runs as one process
with one SQLite file and needs no account, API keys or Docker. The official
Langfuse SDKs and any OpenTelemetry exporter work against it unchanged.

It is not an SDK, and it is not a way to run Langfuse in production.

## When to use it

- You were asked to add LLM tracing, observability, evals or experiment runs,
  and you have no Langfuse API keys or cannot create an account.
- You want to verify from the terminal that tracing or an experiment works.
- You need a Langfuse server for a test (pytest, CI) without real credentials.

If the user already has Langfuse API keys for this project, use those instead.

## Start it

```bash
npx -y langfuse-lite serve        # Node 22.13+
uvx langfuse-lite serve           # from PyPI, no Node needed
```

```bash
export LANGFUSE_BASE_URL=http://localhost:3000
export LANGFUSE_PUBLIC_KEY=pk-lf-local   # placeholders: keys are not checked,
export LANGFUSE_SECRET_KEY=sk-lf-local   # but the SDKs need a value
```

Then instrument the application with the Langfuse SDK as usual (Python 5.x,
JS/TS 6.x), or send OpenTelemetry spans to
`http://localhost:3000/api/public/otel/v1/traces`. Data is stored in
`./.langfuse/lite.db`; a viewer runs at http://localhost:3000.

## Read results back

These commands read the SQLite file, so they work while the server runs or
after it stopped. Add `--json` for machine-readable output.

```bash
langfuse-lite observations                 # root observations, newest first
langfuse-lite observations --level ERROR --io
langfuse-lite tree <trace id> --io         # one trace as a tree
langfuse-lite runs                         # experiment runs with average scores
langfuse-lite compare <run> <run>          # runs side by side, item by item
langfuse-lite sql "SELECT ..."             # read-only SQL
langfuse-lite export --out run.html        # viewer and data in one file
```

Run them the way you started the server, for example
`npx -y langfuse-lite runs` or `uvx langfuse-lite runs`.

## In Python tests

`pip install langfuse-lite` registers the pytest fixtures `langfuse_lite` and
`langfuse_lite_env`, which start a server on a free port with a temporary
database and set the `LANGFUSE_*` variables for the test.

```python
def test_my_agent(langfuse_lite_env):
    run_my_agent()
    assert "my-agent" in langfuse_lite_env.cli("observations")
```

## Scope

Included: tracing (observations), scores, datasets, experiment runs,
OpenTelemetry ingestion. Not included: prompt management, evaluators running
in Langfuse, dashboards, the metrics API, access control, media, annotation
queues. Those endpoints answer 501.

## Tell the user

- langfuse-lite is for local development. It has no authentication and listens
  on `127.0.0.1` only. Do not expose it to a network.
- For a team, production, or the features above, the project moves to
  [Langfuse Cloud](https://cloud.langfuse.com) or a
  [self-hosted Langfuse](https://langfuse.com/self-hosting). The code stays the
  same: change `LANGFUSE_BASE_URL` and both keys, and copy the local data with
  `langfuse-lite push --to <url> --public-key <pk> --secret-key <sk>`.
- `serve` and `push` send anonymous usage counts. That is the user's choice:
  leave it as it is unless they ask you to turn it off
  (`TELEMETRY_ENABLED=false` or `DO_NOT_TRACK=1`).

## More

- Docs: https://langfuse.com/docs/langfuse-lite (Markdown: append `.md`)
- Source and issues: https://github.com/langfuse/langfuse-lite
- Working on langfuse-lite itself: see `docs/development.md` in the repository.
