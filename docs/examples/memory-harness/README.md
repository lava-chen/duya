# Independent Memory Harness

This Harness imports only the public `@duya-ai/harness-sdk` entry points. Its Host supplies the `duya.memory.read/v1` contract slot and explicit resource grants, then binds the Actor to two authorized scopes before delivering its first message. The Harness discovers both scopes, reads each through the adapter, checks that ungranted `trace` and `propose` calls fail, and commits its result.

Run its real-Kernel smoke test from the repository root on Linux with bubblewrap and the Kernel binary built:

```sh
DUYA_REQUIRE_MEMORY_CONTRACT_E2E=1 npx vitest run apps/cli/src/commands/memory/contract-provider.e2e.test.ts
```

The test bundles this entry point, runs it as an `isolated_command` Actor, and checks that its process cannot open the test database directly. The Harness intentionally does not import the Coding Agent or Dreaming implementation. This is a read-side smoke example; standard session evidence export is not implemented by this example yet.
