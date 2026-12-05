# Local model services

The Kernel's **Driver** can manage an inference endpoint for existing model
profiles. It does not load weights itself. The normal AI provider still
translates requests, streams responses, and owns credentials. Coding, TUI,
Desktop, and Web keep using the same model resources and grants.

## Configure a profile and a service

1. Save a model profile with the backend's exact base URL, model ID, and
   effective context limit. For example, a custom OpenAI-compatible profile
   named `strata-qwen4` can use `http://127.0.0.1:18876/v1`.
2. Write `model-services.toml` in the Kernel data directory (typically
   `~/.duya`). Make it a regular file owned by the Kernel user; do not let
   other users write it. The file is only read at Kernel startup.
3. Restart the Kernel when no active work would be interrupted. In the CLI
   use `duya kernel model-services` to see the current status. In a Coding
   TUI, `/model strata-qwen4` selects the saved profile. The `/model` picker
   shows read-only `local:` state badges on bound profiles and refreshes them
   while open. Browsing or selecting a profile does not probe or wake the
   backend; the first model request does.

```toml
[providers.strata]
type = "strata"
profiles = ["strata-qwen4"]
mode = "external"
endpoint = "http://127.0.0.1:18876/v1"
health_path = "/v1/models"
on_exit = "stop"
startup_timeout_ms = 15000
load_timeout_ms = 60000
max_concurrency = 1
```

To let Duya start an installed backend, choose `auto-start` and add a
`command` array containing the executable and its arguments. Use absolute
paths for binaries and profile/config files unless they are resolved by the
daemon's environment. For Ollama, use `endpoint = "http://127.0.0.1:11434/v1"`,
`health_path = "/api/tags"`, and `command = ["ollama", "serve"]`. The endpoint
must match the model profile's base URL, including its API path. Configure
all profiles for the same server under one provider so they share one queue.
If you also want the `default` model resource managed, bind `default` only
when its profile points at the same endpoint.

| Mode | Start behavior | End behavior |
| --- | --- | --- |
| `external` | Probe and reuse an already running service. | Never stop it. |
| `auto-start` | Reuse a healthy service, otherwise start the configured local command. | Apply `on_exit` only to an owned process. |
| `managed` | Start a local foreground command and reject a healthy endpoint already served by an unowned process. | Apply `on_exit` to the owned process group. |

`on_exit = "stop"` stops the owned service on normal Kernel shutdown, including
`SIGTERM`. On Linux, the foreground supervisor gets up to eight seconds to
shut down its children before the Kernel terminates the original process
group. This lets Strata clean up its engine even when the engine has a
separate process group. The fallback does not guarantee cleanup of a separate
group if its supervisor crashes, ignores the signal, or the Kernel is
killed with `SIGKILL`. Use a service supervisor if you need that guarantee.
`detach` intentionally leaves a successfully started service running; failed
starts are cleaned up even in detach mode.

## Readiness and routing

- The Driver validates the response at `/v1/models` or `/api/tags`. For a
  custom health path it expects a JSON object with a supported readiness
  status. An open TCP port alone is not readiness.
- Concurrent requests share startup and a provider-wide inference queue.
  After service readiness the first request for a profile is marked
  `loading_model` until the first streaming delta (or complete non-streaming
  reply), with its own deadline. This shows first-response readiness, not
  GPU residency or proof of later cache hits.
- A configured route fails closed if the AI profile points elsewhere. HTTP
  redirects and automatic cloud fallback are not allowed for that route.
  This does not affect ordinary, unbound profiles.
- The status API is a snapshot of what the Driver last observed. P0 does not
  poll all idle backends, pre-load weights, auto-discover context size, or
  schedule GPU eviction. Desktop/Web status and settings editing can be
  layered on top of `models.services.status`.
- Some Strata builds report context metadata in `GET /v1/models`. Compare the
  exact model's advertised limit with the saved profile when available.
  These fields are not standardized across OpenAI-compatible servers; Duya
  does not use them to overwrite the saved context limit or infer support for
  tool calls.

## Verify from source

After `npm run build:cli` and `npm run kernel:build`:

```sh
node apps/cli/scripts/local-model-service-e2e.mjs
```

The test uses an isolated Kernel and a disposable HTTP model server. Set
`DUYA_TEST_STRATA_URL=http://127.0.0.1:18876/v1` to also run one short
request against an already running Strata service; the test never stops it.

To test **managed** Strata instead of merely reusing it, omit
`DUYA_TEST_STRATA_URL` and run:

```sh
DUYA_TEST_STRATA_BIN=/absolute/path/to/strata \
DUYA_TEST_STRATA_PROFILE=/absolute/path/to/run.profile.json \
node apps/cli/scripts/local-model-service-e2e.mjs
```

The test selects a separate loopback port and data directory. It verifies that
the first inference starts Strata, a response arrives, and the Kernel's
shutdown closes the listener and lets Strata remove its own readiness
record. Only run against real weights if there is enough free memory for a
separate instance. Add `DUYA_TEST_STRATA_MOCK=1` for the real Strata launcher
with its scripted engine (no model weights or GPU).
