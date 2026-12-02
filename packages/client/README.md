# `@duya/client`

Duya Kernel-native client core and local host bootstrapper.

## Exports

- `@duya/client`: Session client, state projection store, and trap approval helpers.
- `@duya/client/host`: Local host bootstrapper (`ensureLocalHost`, `ensureKernelDaemon`, `ensureModelProviders`). Automatically registers `@duya/agent-coding` as the default harness (`duya-coding`) and accepts custom `harnesses` for any `@duya/harness`-built agent.
