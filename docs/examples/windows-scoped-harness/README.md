# Windows minimal scoped Harness example

This is a deliberately limited Windows-native profile for an independently
built, self-contained JavaScript Harness. It performs no file, process,
network, worker, MCP, App, or workspace operations; the model example can
invoke only a model explicitly approved for that session. The Kernel uses
LPAC with the selected `registryRead` OS capability, and a publisher-verified
bundled Node runtime. The usual UDS connection is replaced by the SDK's owned
stdio transport. The same kernel lease/commit/park lifecycle is used.

## Build outside the Duya source tree

Use a compatible Duya Harness SDK package that includes `owned-stdio-v1`
transport. For an engineering candidate, use the exact candidate SDK tarball
and matching protocol tarball supplied with that candidate; do not assume an
older published SDK supports Windows. With a new empty project and Node 22+:

```sh
npm init -y
npm install /path/to/duya-ai-protocol.tgz /path/to/duya-ai-harness-sdk.tgz
npm install --save-dev esbuild
mkdir artifact
npx esbuild echo/echo.mjs --bundle --platform=node --target=node22 --format=esm --outfile=artifact/echo.mjs
```

Copy `echo/duya-plugin.json` into `artifact/`. The import directory must have
exactly those two files, not source code, package.json, node_modules or nested
entry paths. Build the `model/` example analogously as `artifact/model.mjs`
with its corresponding manifest. The Echo has a persisted turn count and
parks between messages. Model uses the explicit allowed resource from its
actor grants and never reads any key or calls an API directly.

In a verified Windows scoped workbench, choose Install local Harness, select
`artifact`, and review name, version, protocol, digest and capabilities in
the native confirmation. Open a session and send a message. For the model
example configure a direct OpenAI-compatible or Anthropic endpoint, select
that model and separately approve access. Reopen a parked session after
restart and explicitly resume it before sending more. Disable is irreversible
in this initial profile, stops owned actors and retains historical journals.

This is not a full Coding/terminal/MCP or arbitrary plug-in backend. A
fixture-signed diagnostic package is not an official release.
