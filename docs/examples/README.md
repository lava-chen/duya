# Standalone Duya examples

Copy an example directory out of the workspace and install its declared dependencies. These examples use the published SDKs, not a sibling source checkout. They still require a running, compatible Duya Kernel.

| Example | From the copied directory |
| --- | --- |
| [Minimal TypeScript Harness](../../kernel/examples/pi-minimal-ts/) | `npm install`; configure the Harness template to execute `node index.mjs`. |
| [Python planner Harness](planner-loop-py/) | `python -m venv .venv`, then `.venv/bin/python -m pip install -r requirements.txt`; configure the template to execute the venv's Python with `main.py`. |
| [TypeScript model provider](model-provider-ts/) | `npm install`; run `node server.mjs --socket <provider-socket> --kernel-socket <kernel-socket>`. Configure the model endpoint and credentials separately. |

Launch the Harnesses through the Kernel so they receive their connection and lease settings. The two Harnesses assume a mounted `/models/mock` provider; the [P0 conformance runner](../../kernel/scripts/run-p0-e2e.mjs) shows template registration, mounts, and grants.

## Quick local run (`dev:harness`)

From the repository root, after building `duya-kerneld` (`npm run kernel:build`):

```bash
# TypeScript minimal harness
npm run dev:harness -- --cmd node --arg kernel/examples/pi-minimal-ts/index.mjs --prompt "Hello Duya"

# Python planner harness
npm run dev:harness -- --cmd python3 --arg docs/examples/planner-loop-py/main.py --prompt "Plan a release"
```

The runner starts an ephemeral `duya-kerneld`, mounts an in-process `/models/mock` provider (returning `"Duya is ready"` by default, configurable with `--mock-reply`), grants `/fs`, `/models/mock`, and `/process`, streams journal events to stdout, and cleans up on park or termination.
