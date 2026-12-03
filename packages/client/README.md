# `@duya/client`

Duya Kernel-native client core and local host bootstrapper.

## Exports

- `@duya/client`: Session client, state projection store, and trap approval helpers.
- `@duya/client/host`: Local host bootstrapper (`ensureLocalHost`, `ensureKernelDaemon`, `ensureModelProviders`). Accepts caller-injected `harnesses` for any `@duya/harness`-built agent without depending on concrete agent packages.
