// Real Desktop + Kernel + deliver_file + Markdown. The model is local and deterministic.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { connectClient } from "@duya-ai/client-sdk";
import { connectWsClient } from "@duya-ai/client-sdk/ws";
import { _electron, expect } from "@playwright/test";

const desktopDir = fileURLToPath(new URL("../", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "duya-artifact-reference-"));
const data = join(root, "data");
const workspace = join(root, "workspace");
const modelSocket = join(root, "fixture-model.sock");
const env = { ...process.env, DUYA_DATA_ROOT: data, DUYA_DEV_LOCAL_HARNESSES: "1",
  DUYA_KERNEL_BIN: process.env.DUYA_KERNEL_BIN ?? resolve(desktopDir, "../../kernel/target/debug/duya-kerneld") };
for (const key of ["DUYA_KERNEL_WS_URL", "DUYA_KERNEL_WS_TOKEN", "DUYA_KERNEL_SOCKET"]) delete env[key];
let app, kernel, ws, calls = 0, modelFailure;
const model = createServer(peer => {
  let buffer = "";
  peer.setEncoding("utf8");
  peer.on("error", () => peer.destroy());
  peer.on("data", chunk => {
    buffer += chunk;
    if (!buffer.includes("\n")) return;
    let id;
    try {
      const req = JSON.parse(buffer.split("\n")[0]);
      id = req.id;
      const first = calls++ === 0;
      const files = ["plot.svg", "result.csv", "report.html", "signal.wav", "clip.webm", "notes.pdf"];
      if (first) assert.ok(req.payload.args.tools?.some(t => t.name === "deliver_file"));
      const output = {
        content: first ? files.map(path => ({type:"tool_use",id:"deliver-"+path,name:"deliver_file",input:{path}}))
          : [{type:"text",text:"See [Supporting data](artifact://file/result.csv) for details.\n\n![Plot](artifact://file/plot.svg)\n\n[Result](artifact://file/result.csv)\n\n[Report](artifact://file/report.html)\n\n[Audio](artifact://file/signal.wav)\n\n[Video](artifact://file/clip.webm)\n\n[PDF](artifact://file/notes.pdf)\n\n[Forbidden](artifact://file/private.txt)"}],
        stopReason: first ? "tool_use" : "end_turn", usage: { inputTokens: 2, outputTokens: 2 }, model: "fixture",
      };
      peer.end(JSON.stringify({ frame: "reply", id, ok: true, result: { output } }) + "\n");
    } catch (error) {
      modelFailure = error;
      peer.end(JSON.stringify({ frame: "reply", id, ok: false, error: { code: "DRIVER_ERROR", message: "Fixture assertion failed", retryable: false } }) + "\n");
    }
  });
});

try {
  await mkdir(data, { mode: 0o700 });
  await mkdir(workspace, { mode: 0o700 });
  await writeFile(join(workspace,"plot.svg"),'<svg xmlns="http://www.w3.org/2000/svg" width="40" height="24"><rect width="40" height="24" fill="purple"/></svg>');
  await writeFile(join(workspace,"result.csv"),"x,y\nrain,57\n");
  await writeFile(join(workspace,"report.html"),"<h2>Measured Result</h2><script>parent.__artifactEscaped=true</script>");
  const wav = Buffer.alloc(44 + 1600);
  for (const [offset, magic] of [[0,"RIFF"],[8,"WAVE"],[12,"fmt "],[36,"data"]]) wav.write(magic,offset);
  wav.writeUInt32LE(36+1600,4); wav.writeUInt32LE(16,16); wav.writeUInt16LE(1,20);
  wav.writeUInt16LE(1,22); wav.writeUInt32LE(8000,24); wav.writeUInt32LE(16000,28);
  wav.writeUInt16LE(2,32); wav.writeUInt16LE(16,34); wav.writeUInt32LE(1600,40);
  await writeFile(join(workspace,"signal.wav"),wav);
  execFileSync("ffmpeg",["-v","error","-f","lavfi","-i","color=purple:s=32x24:r=10","-t","0.3","-c:v","libvpx","-threads","1",join(workspace,"clip.webm")]);
  const content = "0.4 0 0.6 rg 10 20 40 40 re f";
  const objs = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 120 100] /Resources << >> /Contents 4 0 R >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`];
  let pdf = "%PDF-1.4\n";
  const offsets = objs.map((body,i) => { const offset=pdf.length; pdf+=`${i+1} 0 obj\n${body}\nendobj\n`; return offset; });
  const xref = pdf.length;
  pdf += `xref\n0 5\n0000000000 65535 f \n${offsets.map(offset=>String(offset).padStart(10,"0")+" 00000 n \n").join("")}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  await writeFile(join(workspace,"notes.pdf"),pdf);
  await writeFile(join(workspace,"private.txt"),"not registered");

  await writeFile(join(data, "plugins.json"), JSON.stringify({ disabled: [], settings: {
    "builtin:duya-coding": { revision: 1, value: { memory: { enabled: true, providerId: "builtin:duya-dreaming", readPersonal: true } } },
  } }), { mode: 0o600 });
  await new Promise((ok, fail) => { model.once("error", fail); model.listen(modelSocket, ok); });
  app = await _electron.launch({ args: [join(desktopDir, "dist-electron/main.cjs"), `--user-data-dir=${root}/profile`, "--lang=en-US"],
    env, timeout: 20000 });
  const page = await app.firstWindow();
  await expect(page.locator("[data-duya-shell]")).toHaveAttribute("data-active-plugin", "builtin:duya-coding");
  const session = await page.evaluate(cwd => window.duyaHost.protectedSession({
    harnessSpec: { type: "template", name: "duya-coding" }, protocol: "duya.coding/v1",
    environment: { environment: { kind: "local", id: "local:default" },
      workspace: { cwd, alias: "/workspace", roots: [{ path: cwd, mode: "read_write" }] },
      profile: "workspace", overrides: { deny_read: ["**/.env"] } },
    idempotencyKey: "new-chat:" + crypto.randomUUID(),
  }), workspace);
  assert.ok(session?.actor_id);
  const actorId = session.actor_id;
  kernel = await connectClient(join(data, "kernel.sock"));
  const { wsUrl, token } = await page.evaluate(() => window.duyaHost.kernel.getEndpoint());
  ws = await connectWsClient(wsUrl, { token });
  // Replace only the temporary Kernel's empty model provider with this fixture.
  await kernel.resources.unregisterProvider("/models/");
  await kernel.resources.registerProvider({ prefix: "/models/", endpoint: { type: "unix_socket", path: modelSocket },
    descriptors: [{ resource: "/models/default", action: "complete", description: "Local model fixture",
      args_schema: { type: "object" }, result_schema: null, fast_path: false, side_effect: false }] });
  await kernel.channels.send({ actor_id: actorId, priority: "normal", idempotency_key: "artifact-smoke",
    payload: { kind: "user_msg", content: [{ type: "text", text: "Artifact reference smoke task" }] } });
  let entries;
  await expect.poll(async () => {
    if (modelFailure) throw modelFailure;
    entries = (await kernel.actors.entries({ actor_id: actorId, limit: 200 })).entries;
    return entries.filter(row => row.kind === "artifacts.item").length;
  }, { timeout: 18000 }).toBe(6);
  const plot = entries.find(row => row.kind === "artifacts.item" && row.data.path === "plot.svg");
  const chunk = await ws.call("workspace.artifacts.read", {actor_id:actorId,entry_id:plot.entry_id,offset:0});
  assert.match(Buffer.from(chunk.data,"base64").toString(), /fill="purple"/);
  const ordinary = entries.find(row => row.kind === "conversation.user_msg");
  await assert.rejects(ws.call("workspace.artifacts.read",{actor_id:actorId,entry_id:ordinary.entry_id,offset:0}));
  await assert.rejects(ws.call("workspace.artifacts.read",{actor_id:actorId,entry_id:plot.entry_id,offset:0,path:"private.txt"}));
  await page.reload();
  await page.getByText("Artifact reference smoke task",{exact:true}).first().click({timeout:15000});
  await page.getByRole("button",{name:"Supporting data"}).click();
  await expect(page.getByRole("dialog",{name:"result.csv"}).getByRole("cell",{name:"rain"})).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog",{name:"result.csv"})).toHaveCount(0);
  await expect(page.locator('[data-duya-artifact][data-block="true"]').filter({hasText:"result.csv"})).toBeVisible();
  const plotImage = page.getByRole("img",{name:"Plot"});
  await expect(plotImage).toBeVisible();
  await expect.poll(()=>plotImage.evaluate(img=>img.naturalWidth)).toBe(40);
  const rows = page.locator('[data-duya-artifact][data-block="true"]');
  const csvRow = rows.filter({hasText:"result.csv"});
  const htmlRow = rows.filter({hasText:"report.html"});
  assert.equal(await page.locator('[data-duya-entry="artifacts.item"]').count(),0,"registration records must not be duplicated in the conversation");
  const csvBox = await csvRow.boundingBox(), htmlBox = await htmlRow.boundingBox();
  assert(csvBox && htmlBox && Math.abs(htmlBox.y-csvBox.y-csvBox.height)<2,"adjacent artifact rows must form one block");
  const preview = async (name) => {
    await rows.filter({hasText:name}).getByRole("button",{name:"Open "+name,exact:true}).click();
    await page.getByRole("menuitem",{name:"Preview in Duya"}).click();
    return page.getByRole("dialog",{name});
  };
  let modal = await preview("result.csv");
  await expect(modal.getByRole("cell",{name:"rain"})).toBeVisible();
  await page.keyboard.press("Escape");
  modal = await preview("report.html");
  await expect(modal.frameLocator('iframe[title="Report"]').getByText("Measured Result")).toBeVisible();
  assert.equal(await page.evaluate(()=>window.__artifactEscaped), undefined);
  await page.keyboard.press("Escape");
  for (const [file, media] of [["signal.wav","audio"],["clip.webm","video"]]) {
    modal = await preview(file);
    const player = modal.locator(media);
    await expect(player).toBeVisible();
    await expect.poll(()=>player.evaluate(node=>node.readyState)).toBeGreaterThan(0);
    await page.keyboard.press("Escape");
  }
  await expect(page.getByText("Forbidden")).toBeVisible();
  await expect(page.getByRole("link",{name:"Forbidden"})).toHaveCount(0);
  modal = await preview("notes.pdf");
  await modal.getByRole("button",{name:"Preview notes.pdf"}).click();
  await expect(page.getByRole("img",{name:"notes.pdf, page 1"})).toBeVisible();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await app.evaluate(({shell})=>{
    globalThis.artifactActions=[];
    shell.openPath=async path=>{globalThis.artifactActions.push(["open",path]);return "";};
    shell.showItemInFolder=path=>{globalThis.artifactActions.push(["reveal",path]);};
  });
  for (const label of ["Open in default app","Show in file manager"]) {
    await csvRow.getByRole("button",{name:"Open result.csv",exact:true}).click();
    await page.getByRole("menuitem",{name:label}).click();
  }
  await expect.poll(()=>app.evaluate(()=>globalThis.artifactActions)).toEqual([
    ["open",join(workspace,"result.csv")], ["reveal",join(workspace,"result.csv")],
  ]);
  const downloaded = join(root,"downloaded.csv");
  await app.evaluate(({BrowserWindow}, path)=>{
    const { session } = BrowserWindow.getAllWindows()[0].webContents;
    session.once("will-download", (_event, item) => item.setSavePath(path));
  },downloaded);
  await csvRow.getByRole("button",{name:"Open result.csv",exact:true}).click();
  await page.getByRole("menuitem",{name:"Download copy"}).click();
  await expect.poll(()=>readFile(downloaded,"utf8").catch(()=>""),{timeout:8000}).toBe("x,y\nrain,57\n");
  const { grants } = await kernel.resources.grants(actorId);
  const readable = grants.filter(g => ["*", "/fs", "/fs/*"].includes(g.resource_pattern) &&
    g.actions.some(action => action === "read" || action === "*") && g.revoked_at_ms === null);
  assert.ok(readable.length > 0);
  for (const grant of readable) {
    await kernel.resources.revoke(actorId, grant.grant_id);
  }
  await assert.rejects(ws.call("workspace.artifacts.read", {actor_id:actorId,entry_id:plot.entry_id,offset:0}));
  await assert.rejects(page.evaluate(req=>window.duyaHost.pluginService("builtin:duya-coding","coding-artifact-local-action",req),
    {actorId,entryId:plot.entry_id,action:"reveal"}));

  console.log("PASS real Desktop and Kernel: SVG and media load, CSV, PDF and static HTML preview; forged references and revoked reads are rejected.");
} finally {
  ws?.close();
  kernel?.close();
  await app?.close();
  if (model.listening) await new Promise(ok => model.close(ok));
  await rm(root, { recursive: true, force: true });
}
