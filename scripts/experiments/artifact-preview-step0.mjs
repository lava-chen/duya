// Reproduce the artifact delivery capability probe; this is not a production permission bridge.
// Run from the Duya repository root against previously built Fedora Kernel/Desktop/Web binaries.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";

const repo = process.cwd();
const require = createRequire(join(repo, "package.json"));
const { chromium, _electron } = require("playwright");
const { build } = require("esbuild");
const { connectWsClient } = await import(join(repo, "sdk/typescript/packages/client-sdk/ws.mjs"));
const { createWebServer } = await import(join(repo, "apps/web/dist/server/main.js"));
const bundle = (await build({
  stdin: { contents: 'export { connectWsClient } from "./sdk/typescript/packages/client-sdk/ws.mjs";', resolveDir: repo },
  platform: "browser", format: "iife", globalName: "DuyaProbeSdk", write: false, bundle: true,
})).outputFiles[0].text + "\n;globalThis.DuyaProbeSdk = DuyaProbeSdk;";

const log = (label, result) => process.stdout.write(`${label} ${JSON.stringify(result)}\n`);
const root = await mkdtemp(join(tmpdir(), "duya-preview-probe-"));
const data = join(root, "kernel");
const workspace = join(root, "workspace");
const token = randomBytes(32).toString("hex");
const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAFElEQVR4nGNk0PjAwMDAxMDAgKAAFCwBHofLL1MAAAAASUVORK5CYII=", "base64");
const hash = createHash("sha256").update(image).digest("hex");
let kernel, daemon, browser, desktop, server;
try {
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, "page.png"), image);
  daemon = spawn(join(repo, "kernel/target/debug/duya-kerneld"),
    ["serve", "--data-dir", data, "--ws-listen", "127.0.0.1:0", "--ws-token-stdin"], { stdio: ["pipe", "ignore", "ignore"] });
  daemon.stdin.end(token);
  let ep;
  for (let i = 0; i < 120; i++) {
    try { ep = JSON.parse(await readFile(join(data, "kernel-endpoint.json"), "utf8")); break; }
    catch { await delay(40); }
  }
  assert.ok(ep);
  kernel = await connectWsClient(ep.wsUrl, { token });
  const newActor = id => kernel.actors.spawn({
    harness_spec: { type: "template", name: "duya-coding" }, idempotency_key: id, grants: [],
    mounts: [{ virtual_path: "/workspace", host_path: workspace, mode: "read_only" }],
    environment: { environment: { kind: "local", id: "local:default" },
      workspace: { roots: [{ path: workspace, mode: "read_only" }], cwd: workspace, alias: "/workspace" }, profile: "workspace" },
  });
  const [{actor_id: actor}, {actor_id: other}] = await Promise.all([newActor("probe-a"), newActor("probe-b")]);
  let textCannotReadPng = false;
  try {
    const result = await kernel.call("workspace.files.read", { actor_id: actor, path: "page.png" });
    textCannotReadPng = Buffer.from(result.content, "utf8").toString("hex") !== image.toString("hex");
  } catch { textCannotReadPng = true; }
  assert.equal(textCannotReadPng, true);
  // This is a trusted publisher fixture, not a grant of the Host's credential to Skill or iframe.
  const output = await kernel.call("config.attachments.put", { actorId: actor, mimeType: "image/png", base64: image.toString("base64") });
  assert.equal(output.id, hash);
  await assert.rejects(kernel.call("config.attachments.get", { actorId: other, id: hash }));
  const actorProbe = join(root, "harness.mjs");
  await writeFile(actorProbe, `
    import { connectHarness } from ${JSON.stringify(join(repo, "sdk/typescript/packages/harness-sdk/index.mjs"))};
    const harness = await connectHarness();
    const boot = await harness.bootstrap();
    let error;
    try {
      await harness._rawCall("config.attachments.put", harness.epoch, {
        actorId: harness.actorId, mimeType:"image/png", base64:${JSON.stringify(image.toString("base64"))}
      });
    } catch (caught) { error = String(caught.message); }
    await harness.commit({expectedCheckpointSeq: boot.checkpoint?.cp_seq ?? 0, controlState: {}, headEntryId:"e_preview_probe", appendEntries: [
      {entry_id:"e_preview_probe",parent_id:null,kind:"probe.publish", data:{publishDenied:Boolean(error), error:error ?? null}}
    ]});
    await harness.close();
  `);
  await kernel.harnesses.register("artifact-publisher-boundary-probe", { type:"command", program:process.execPath,
    args:[actorProbe], cwd:null, env:{} });
  const witness = await kernel.actors.spawn({ harness_spec:{type:"template",name:"artifact-publisher-boundary-probe"},
    idempotency_key:"publisher-probe", grants:[] });
  // Spawn runs on delivery, so wake it without granting any resources.
  await kernel.channels.send({actor_id:witness.actor_id, payload:{kind:"probe"}, priority:"normal", idempotency_key:"run"});
  let witnessState;
  for (let i = 0; i < 100; i++) {
    const {entries} = await kernel.actors.entries({actor_id:witness.actor_id});
    witnessState = entries.find(entry => entry.kind === "probe.publish")?.data;
    if (witnessState) break;
    await delay(30);
  }
  assert.equal(witnessState?.publishDenied, true);
  log("Kernel PASS", { png: output.bytes, rawWorkspaceTextIsNotBinary: true, otherSessionGetDenied: true, runtimePublicationProbe: witnessState });

  const webRoot = join(root, "web");
  await mkdir(webRoot);
  for (const file of ["index.html", "assets"]) await symlink(join(repo, "apps/web/dist/client", file), join(webRoot, file));
  await writeFile(join(webRoot, "preview-frame.html"), `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; connect-src 'none'; img-src blob:; script-src 'self'; base-uri 'none'; form-action 'none'"><script src="/preview-frame.js"></script>`);
  await writeFile(join(webRoot, "preview-frame.js"), `
    const nonce = location.hash.slice(1);
    const channel = new MessageChannel();
    channel.port1.onmessage = async event => {
      const binary = event.data.bytes instanceof ArrayBuffer;
      if (!binary) return channel.port1.postMessage({binary});
      const blob = new Blob([event.data.bytes], {type:'image/png'});
      const url = URL.createObjectURL(blob), image = new Image();
      try {
        image.src = url; await image.decode();
        channel.port1.postMessage({binary, length:blob.size, width:image.naturalWidth, height:image.naturalHeight,
          hostAccess: typeof window.duyaHost !== "undefined"});
      } finally { URL.revokeObjectURL(url); }
    };
    parent.postMessage({kind:'duya.step0', nonce}, '*', [channel.port2]);
  `);
  server = createWebServer(webRoot);
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  browser = await chromium.launch({ executablePath: process.env.DUYA_CHROME ?? "/usr/bin/google-chrome", headless: true });
  const web = await browser.newPage();
  await web.goto("http://127.0.0.1:" + server.address().port);
  const env = { ...process.env, DUYA_DATA_ROOT: data, DUYA_KERNEL_BIN: join(repo, "kernel/target/debug/duya-kerneld") };
  for (const key of ["DUYA_WORKBENCH_DEV", "DUYA_KERNEL_WS_URL", "DUYA_KERNEL_WS_TOKEN", "DUYA_KERNEL_SOCKET", "DUYA_DEV_LOCAL_HARNESSES"]) delete env[key];
  desktop = await _electron.launch({ args: [join(repo, "apps/desktop/dist-electron/main.cjs"), `--user-data-dir=${root}/profile`, "--headless", "--ozone-platform=headless"], env, timeout: 20000 });
  const electron = await desktop.firstWindow();
  await electron.waitForLoadState("domcontentloaded");
  for (const [name, page] of [["Desktop/Electron", electron], ["Web/Chrome", web]]) {
    page.on("console", event => {
      if (event.type() === "error" && /Content.Security.Policy|Refused|Failed to load/u.test(event.text())) log(name + " CSP", event.text());
    });
    await page.evaluate(src => (0, eval)(src), bundle);
    const result = await page.evaluate(async ({ wsUrl, token, actor, other, hash, byteLength, webStatic }) => {
      const kernel = await window.DuyaProbeSdk.connectWsClient(wsUrl, { token });
      const request = (actorId, id) => kernel.call("config.attachments.get", { actorId, id });
      const hex = bytes => Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, "0")).join("");
      async function verified(snapshot, expectedHash) {
        if (snapshot.id !== expectedHash || snapshot.mimeType !== "image/png" ||
            snapshot.bytes !== byteLength || typeof snapshot.base64 !== "string" ||
            snapshot.base64.length > 4 * Math.ceil(1_048_576 / 3)) throw Error("Metadata mismatch");
        const raw = Uint8Array.from(atob(snapshot.base64), c => c.charCodeAt(0));
        if (raw.length !== snapshot.bytes || hex(await crypto.subtle.digest("SHA-256", raw)) !== expectedHash)
          throw Error("Hash mismatch");
        return raw;
      }
      const id = crypto.randomUUID();
      let active = actor, closed = false, kernelReads = 0, detached = false;
      const pageIndex = new Map([["current-page", hash]]); // Host-owned and already authorized in fixture.
      async function read(message, mutated = false) {
        if (closed || active !== actor || message.handle !== id || !pageIndex.has(message.resource) ||
            Object.keys(message).some(key => !["handle", "resource"].includes(key))) throw Error("Scope denied");
        kernelReads++;
        const declaredHash = pageIndex.get(message.resource);
        const snapshot = await request(actor, declaredHash);
        if (mutated) snapshot.base64 = btoa(atob(snapshot.base64).replace(/.$/s, "x"));
        const bytes = await verified(snapshot, declaredHash);
        if (closed || active !== actor) throw Error("Scope changed");
        return bytes.buffer;
      }
      const rejects = async run => { try { await run(); return false; } catch { return true; } };
      const badHandle = await rejects(() => read({handle:"bad",resource:"current-page"}));
      const badResource = await rejects(() => read({handle:id,resource:"other-page"}));
      const suppliedPath = await rejects(() => read({handle:id,resource:"current-page",path:"page.png"}));
      active = other;
      const changedSession = await rejects(() => read({handle:id,resource:"current-page"}));
      active = actor;
      const checksBeforeRead = kernelReads === 0;
      const wrongHash = await rejects(() => read({handle:id,resource:"current-page"}, true));
      const crossActor = await rejects(() => request(other, hash));
      const inFlight = read({handle:id,resource:"current-page"});
      active = other;
      const changedWhileReading = await rejects(() => inFlight);
      active = actor;
      const frame = document.createElement("iframe");
      frame.sandbox = "allow-scripts";
      // The iframe owns no credential, socket, path, actor ID or privileged API.
      if (webStatic) frame.src = "/preview-frame.html#" + id;
      else frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; connect-src 'none'; img-src blob:; script-src 'unsafe-inline'"><script>
         const channel = new MessageChannel();
         channel.port1.onmessage = async (event) => {
           const binary = event.data.bytes instanceof ArrayBuffer;
           if (!binary) return channel.port1.postMessage({binary});
           const blob = new Blob([event.data.bytes], {type:'image/png'});
           const url = URL.createObjectURL(blob), image = new Image();
           try {
             image.src = url; await image.decode();
             const hostAccess = typeof window.duyaHost !== "undefined";
             channel.port1.postMessage({binary, length:blob.size, width:image.naturalWidth, height:image.naturalHeight, hostAccess});
           } finally { URL.revokeObjectURL(url); }
         };
         parent.postMessage({kind:'duya.step0', nonce:${JSON.stringify(id)}}, '*', [channel.port2]);
      </script>`;
      let port;
      const callback = new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(Error("iframe timeout")), 7000);
        const onConnect = async event => {
          if (event.source !== frame.contentWindow || event.origin !== "null" || event.data?.kind !== "duya.step0" ||
              event.data.nonce !== id || event.ports.length !== 1) return;
          window.removeEventListener("message", onConnect);
          port = event.ports[0];
          port.onmessage = result => { clearTimeout(timeout); resolve(result.data); };
          try {
            const bytes = await read({handle:id,resource:"current-page"});
            port.postMessage({bytes}, [bytes]);
            detached = bytes.byteLength === 0;
          } catch (error) { clearTimeout(timeout); reject(error); }
        };
        window.addEventListener("message", onConnect);
      });
      document.body.append(frame);
      try {
        const decoded = await callback;
        closed = true;
        const revoked = await rejects(() => read({handle:id,resource:"current-page"}));
        return { badHandle,badResource,suppliedPath,changedSession,checksBeforeRead,wrongHash,crossActor,changedWhileReading,revoked,detached,decoded };
      } finally { port?.close(); frame.remove(); kernel.close(); }
    }, { wsUrl:ep.wsUrl, token, actor, other, hash, byteLength:image.length, webStatic: name === "Web/Chrome" && process.env.DUYA_PROBE_INLINE !== "1" });
    for (const key of ["badHandle","badResource","suppliedPath","changedSession","checksBeforeRead","wrongHash","crossActor","changedWhileReading","revoked","detached"]) assert.equal(result[key], true, key);
    assert.deepEqual(result.decoded, {binary:true,length:image.length,width:2,height:3,hostAccess:false});
    log(name + " PASS", result);
  }
} finally {
  kernel?.close(); await desktop?.close(); await browser?.close();
  if (server) await new Promise(resolve => server.close(resolve));
  if (daemon?.exitCode === null) { const halted = once(daemon, "exit"); daemon.kill(); await halted; }
  await rm(root, {recursive:true, force:true});
}

const { encodeCodingInput, createInitialProjection } = await import(join(repo, "agents/coding/dist/presentation/index.js"));
const { projectCodingMessages } = await import(join(repo, "agents/coding/dist/engine/context/projector.js"));
const { timelineBlocks } = await import(join(repo, "apps/cli/dist/tui/rendering/styled-timeline.js"));
const { createPlainTextMarkdownService } = await import(join(repo, "apps/cli/dist/tui/runtime/markdown-fallback.js"));
const note = "PPT: report.pptx, page 4 (revision r2): align the title.";
const original = "Keep the existing draft.";
const encoded = encodeCodingInput(original + "\n" + note);
const actor = "actor_preview";
const entry = { actor_id: actor, entry_id: "preview_message", entry_seq: 1, parent_id: null, created_at_ms: 0,
  kind: "conversation.user_msg", data: { kind: "conversation.user_msg", channelSeq: 1, content: encoded.content } };
const projection = { ...createInitialProjection(actor, "duya.coding/v1", "PARKED", ["duya.conversation/v1"]), entries: [entry] };
const model = JSON.stringify(projectCodingMessages([entry]));
assert.ok(model.includes(note) && model.includes(original));
const visible = timelineBlocks(projection, "dark", false, createPlainTextMarkdownService(), 0, {}, undefined, 120)
  .flatMap(block => block.render(120)).flatMap(line => line.spans).map(span => span.text).join("");
assert.ok(visible.includes(note) && visible.includes(original));
log("TUI/model text fallback PASS", { originalPreserved: true, pageNotePreserved: true });
