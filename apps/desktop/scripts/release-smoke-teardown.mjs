// A bounded diagnostic for the smoke fixture, not a production shutdown fix.
export async function finishReleaseSmoke({
  app, removeProfile, requestQuit, timeoutMs = 6000, log = console.log,
}) {
  async function phase(name, action, details = () => "") {
    const start = Date.now();
    log(`TEARDOWN START: ${name}`);
    let timer;
    try {
      await Promise.race([
        Promise.resolve().then(action),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${name} timed out after ${timeoutMs}ms`)), timeoutMs);
        }),
      ]);
      log(`TEARDOWN OK: ${name} (${Date.now() - start}ms)${details()}`);
    } catch (error) {
      log(`TEARDOWN FAIL: ${name} (${Date.now() - start}ms)${details()}`);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  if (app) {
    const child = app.process();
    const details = () =>
      ` pid=${child.pid ?? "unknown"} exit=${child.exitCode ?? "none"} signal=${child.signalCode ?? "none"} stdoutEnded=${child.stdout?.readableEnded ?? "n/a"} stderrEnded=${child.stderr?.readableEnded ?? "n/a"}`;
    if (requestQuit) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`Electron exited before the shutdown request:${details()}`);
      }
      // Playwright may retain extra IPC descriptors after Electron exits.
      // Observe the child and both output streams independently of those handles.
      const cleanup = [];
      function observe(emitter, event) {
        return new Promise(resolve => {
          const done = () => resolve();
          emitter.once(event, done);
          cleanup.push(() => emitter.off(event, done));
        });
      }
      try {
        await phase("Electron graceful process shutdown", async () => {
          const drained = [child.stdout, child.stderr].map(stream => {
            if (!stream) throw new Error("Missing Electron output stream");
            if (stream.readableEnded) return Promise.resolve();
            const ended = observe(stream, "end");
            stream.resume();
            return ended;
          });
          await Promise.all([observe(child, "exit"), ...drained, Promise.resolve().then(requestQuit)]);
          if (child.exitCode !== 0 || child.signalCode !== null ||
              !child.stdout.readableEnded || !child.stderr.readableEnded) {
            throw new Error(`Electron process or pipes did not close cleanly:${details()}`);
          }
        }, details);
      } finally {
        for (const remove of cleanup) remove();
      }
    } else {
      await phase("Playwright Electron close", () => app.close(), details);
    }
    if (child.exitCode === null || child.signalCode !== null || child.exitCode !== 0) {
      throw new Error(`Electron did not exit normally:${details()}`);
    }
  }
  // Never delete a profile under a hanging app. The enclosing stage owns
  // the process tree and removes its temporary directory after teardown.
  await phase("remove isolated profile", removeProfile);
}
