// A bounded diagnostic for the smoke fixture, not a production shutdown fix.
export async function finishReleaseSmoke({
  app, removeProfile, timeoutMs = 6000, log = console.log,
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
    await phase("Playwright Electron close", () => app.close(), details);
    if (child.exitCode === null || child.signalCode !== null || child.exitCode !== 0) {
      throw new Error(`Electron did not exit normally:${details()}`);
    }
  }
  // Never delete a profile under a hanging app. The enclosing stage owns
  // the process tree and removes its temporary directory after teardown.
  await phase("remove isolated profile", removeProfile);
}
