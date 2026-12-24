# Windows CLI package-only mode

On an isolated Windows packaging lane with the intended target architecture,
after the pinned native build and CLI build, use the non-default option:

```powershell
npm run -w @duya/cli package -- --windows-package-only --kernel <pinned-staged-duya-kerneld.exe> --output <new-directory>
```

Use the official, independently pinned Node distribution (its license next to
the executable), and set:

- `DUYA_CANDIDATE_SHA` and `DUYA_CANDIDATE_TREE`: exact clean product checkout.
- `DUYA_WINDOWS_NODE_VERSION`: exact version including `v`, matching process.version.
- `DUYA_WINDOWS_NODE_SHA256`, `DUYA_WINDOWS_NODE_LICENSE_SHA256`: expected raw
  executable/license SHA-256 from reviewed runner inputs.

The package script still checks target PE architecture, initial and staged
Kernel receipt, native daemon/bridge receipt, official Node byte pins, and the
five-role Provider runtime manifest including the worker. It rechecks the
staged bytes and clean product checkout before renaming the output. It
continues to use the build-time Node/npm to stage locked runtime dependencies
with lifecycle scripts disabled. It does not execute the staged daemon, the
staged Node executable, or the staged CLI (including any version probe).

The output root has `native-validation.json` bound to the source and runtime
hashes: `PENDING_NATIVE_VALIDATION`, Kernel and CLI version probes `NOT_RUN`.
This receipt is not permission to install/publish or native functional
evidence. A subsequent separately authorized native run must validate the
actual package; do not rewrite this build receipt as proof. Default invocation
without this flag still runs both original version probes.
