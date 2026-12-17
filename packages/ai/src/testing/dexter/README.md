# Dexter prediction boundary (Phase 2)

[Protocol source pinned to d0599e341ebfc1e4327d3c1020105bc5c9c7f20e](https://github.com/Steelman-Labs/dexter/tree/d0599e341ebfc1e4327d3c1020105bc5c9c7f20e/src).
`v106.fixture.json` contains binary messages encoded with that revision's
`vla_protocol.messages.encode`, Python msgpack 1.1.2 and a synthetic solid-color
8×8 JPEG. The fixture exercises wire shapes, not the upstream model or its
supported capture dimensions. The Python sources are not part of this package.

`wire.ts` is an inert, transport-independent prediction-protocol witness.
It does not start a WebSocket or server, register a capability, capture a
screen, or move input. It demonstrates setup, prediction result ordering,
and episode reset without inventing a server-side reset or cancel message.
The pinned server needs image bytes on each observation even though the base
wire decoder allows nil. Late results after reset are ignored locally; no
claim is made that remote inference was cancelled. A later transport owner
must enforce deadlines while waiting for acknowledgements and close the
connection on timeout or authorization revocation.

## Trusted local transport

`@duya/ai/action/dexter` exports `createLocalDexterActionProvider` for a
Host-reviewed, exact numeric-loopback `http://…/ws` route. The Host owns the
bearer key, geometry, approved warmup frame and episode lease. The adapter
only encodes observations and decodes same-episode predictions; it does not
start the provider, capture the screen, or apply any step. Each socket has one
pending observation, bounded messages and handshake/prediction deadlines.
Cancellation fences the whole socket and does not replay an observation.

```bash
npm run -w @duya/ai build
node --test packages/ai/src/testing/dexter/local-provider.test.mjs
```

## Isolated prediction-only GPU smoke (Fedora/Linux)

`real-smoke.mjs` launches a separate, authenticating, ephemeral-loopback
upstream server via `serve-local.py`. Neither script can access a desktop,
capture its contents or execute actions. The test inputs are two generated
JPEGs containing circles; results report timings and action row counts,
not executable instructions. Dependencies and weights must already be on
disk. No installation, credentials from other services, or network access
are needed during the smoke.

- Source revision: [d0599e341ebfc1e4327d3c1020105bc5c9c7f20e](https://github.com/Steelman-Labs/dexter/tree/d0599e341ebfc1e4327d3c1020105bc5c9c7f20e).
- Published model snapshot: [SteelmanLabs/Dexter-1-0.8B @ 145b45ae6225c1623f0da38c93705b7cb0a6a4c6](https://huggingface.co/SteelmanLabs/Dexter-1-0.8B/tree/145b45ae6225c1623f0da38c93705b7cb0a6a4c6).
  The probe checks the safetensors file is 4,433,456,944 bytes and has the
  pinned SHA-256. Supply the complete trusted snapshot, including processor
  and preprocessor files.
- Use Python 3.13 and the pinned checkout's `src/server/uv.lock`
  (`uv sync --locked --no-dev --python 3.13` in `src/server`, when
  installation is appropriate). The pinned source uses PyTorch 2.10.0
  on Linux and pins Transformers 5.3.0 and LeRobot 0.5.1.
- Node 22+ and ImageMagick provide the test client and synthetic imagery.
  The probe needs at least 10 GiB available system RAM and 8 GiB free VRAM
  before launching. These are conservative local guardrails, not official
  requirements or measurements. The upstream loader constructs host-side
  model tensors and loads safetensors on CPU before the CUDA transfer.

From the Duya repository root:

```bash
npm run -w @duya/ai build
node --test packages/ai/src/testing/dexter/real-smoke.test.mjs # Binary transport fixture, no model
node packages/ai/src/testing/dexter/real-smoke.mjs --preflight
node packages/ai/src/testing/dexter/real-smoke.mjs --run \
  /path/to/pinned/dexter /path/to/pinned/dexter/src/server/.venv/bin/python \
  /path/to/pinned/model-snapshot
```

Success requires the real server's configuration and synthetic-image
warmup, one prediction in the first episode, and five in a second episode
on the same connection. We locally replay the first episode's real raw result
during and after reset and confirm it is rejected; this does not claim that
the server cancelled computation in flight. The client also tests duplicate
rejection. Timing separately reports server startup, warmup, each
request-to-result round trip, and the server's inference time. CUDA memory
reports Torch peak allocated/reserved bytes converted to MiB, not
whole-system or driver VRAM. No prediction is dispatched to input devices.

### 2026-12-16 preflight outcome

Fedora RTX 5060 Ti: 16,311 MiB total VRAM, 12,316 MiB free, driver 620.85.02;
host only 3,175 MiB RAM available and swap nearly exhausted. The preflight
correctly refused to start. No Python environment or weights were installed,
and no actual latency, prediction quality, or peak VRAM was measured. Wire
unit tests and an authenticated loopback **fixture** verified the reset,
replay rejection, and transport mechanics separately; these are not model
acceptance.
