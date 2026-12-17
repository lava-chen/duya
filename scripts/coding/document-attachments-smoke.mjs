import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { connectWsClient } from "@duya-ai/client-sdk/ws";
import { buildCodingGrants } from "@duya/agent-coding/permissions";
import { encodeCodingInput } from "@duya/agent-coding/presentation";
import { resolveKerneldBinary } from "@duya/client/host";
import { chromium } from "playwright";
import { createServer } from "vite";
import { preparePluginDev } from "../../apps/desktop/scripts/prepare-plugin-dev.mjs";

function fixturePdf(text = true) {
  const stream = source => `<< /Length ${source.length} >>\nstream\n${source}\nendstream`;
  const pages = [text ? "BT /F1 20 Tf 30 200 Td (Rainfall report) Tj ET" : "10 20 50 75 re f",
    text ? "BT /F1 20 Tf 30 200 Td (Second page) Tj ET" : "30 30 30 80 re f"];
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    ...pages.map((_, i) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 300] /Resources << /Font << /F1 5 0 R >> >> /Contents ${i + 6} 0 R >>`),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", ...pages.map(stream),
  ];
  let result = "%PDF-1.4\n";
  const offsets = [];
  for (const [i, object] of objects.entries()) {
    offsets.push(result.length);
    result += `${i + 1} 0 obj\n${object}\nendobj\n`;
  }
  const index = result.length;
  result += `xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) result += `${String(offset).padStart(10, "0")} 00000 n \n`;
  result += `trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R >>\nstartxref\n${index}\n%%EOF\n`;
  return Buffer.from(result, "ascii");
}
const dataDir = await mkdtemp(join(tmpdir(), "duya-pdf-ui-"));
const token = randomBytes(32).toString("hex");
let daemon, host, server, browser, settings;
try {
  daemon = spawn(resolveKerneldBinary(), ["serve", "--data-dir", dataDir, "--ws-listen", "127.0.0.1:0", "--ws-token-stdin"],
    { stdio: ["pipe", "ignore", "inherit"] });
  daemon.stdin.end(token);
  let wsUrl;
  for (let i = 0; i < 100 && !wsUrl; i++) {
    wsUrl = await readFile(join(dataDir, "kernel-endpoint.json"), "utf8").then(text => JSON.parse(text).wsUrl, () => undefined);
    if (!wsUrl) await delay(50);
  }
  assert(wsUrl);
  settings = await connectWsClient(wsUrl, { token });
  const modelRequests = [];
  host = await preparePluginDev({ dataDir, ephemeral: true, mcpServers: [],
    profiles: [{ id: "default", protocol: "openai", upstreamModel: "fixture", baseUrl: "https://coding-fixture.invalid/v1" }],
    fetchImpl: async (url, req) => {
      assert.equal(new URL(url).hostname, "coding-fixture.invalid");
      modelRequests.push(req.body);
      return Response.json({ choices: [{ message: { content: "Read the extracted text." }, finish_reason: "stop" }] });
    },
  });
  const { actor_id } = await host.sessions.createSession({
    harnessSpec: { type: "template", name: "duya-coding" }, protocol: "duya.coding/v1", grants: buildCodingGrants("ask"),
  });
  server = await createServer({ configFile: false, css: { postcss: resolve("agents/coding") },
    server: { host: "127.0.0.1", port: 0, watch: null }, logLevel: "error" });
  await server.listen();
  browser = await chromium.launch({ executablePath: process.env.DUYA_CHROME || undefined });
  const page = await browser.newPage({ viewport: { width: 680, height: 600 } });
  const errors = [];
  const external = [];
  page.on("pageerror", error => errors.push(String(error)));
  await page.route("https://fixture.invalid/**", route => { external.push(route.request().url()); return route.abort(); });
  await page.addInitScript(fixture => { window.fixture = fixture; }, {
    wsUrl, token, actorId: actor_id, pdf: [...fixturePdf()], scan: [...fixturePdf(false)],
  });
  page.setDefaultTimeout(8000);
  await page.goto(new URL("/scripts/coding/fixtures/document-attachments.html", server.resolvedUrls.local[0]).href);
  const validateDraftLayout = async () => {
    const image = page.getByRole("img", { name: "image.png" });
    await image.waitFor();
    const field = page.getByRole("textbox", { name: "Attachment fixture input" });
    await field.fill("Check the enabled send color");
    assert.deepEqual(await page.getByRole("button", { name: "Send fixture" }).evaluate(button => {
      const css = getComputedStyle(button);
      return [button.disabled, css.backgroundColor, css.color];
    }), [false, "rgb(20, 109, 206)", "rgb(255, 255, 255)"]);
    assert(await field.evaluate(f => {
      const card = f.parentElement;
      const row = card.querySelector('[data-slot="attachments"]');
      const actions = card.querySelector('[data-slot="trailing"]');
      return row?.querySelector('img[alt="image.png"]') && getComputedStyle(card).borderTopWidth !== '0px'
        && row.getBoundingClientRect().bottom <= f.getBoundingClientRect().top
        && f.getBoundingClientRect().bottom <= actions.getBoundingClientRect().top
        && card.getBoundingClientRect().right <= innerWidth;
    }), "the card wraps the draft preview, then text, then actions");
    for (const name of ["image.png", "report.pdf", "values.csv", "notes.md"]) {
      const remove = page.getByRole("button", { name: `Remove ${name}`, exact: true });
      assert(await remove.evaluate(button => {
        const tile = button.parentElement.parentElement.getBoundingClientRect();
        const rect = button.getBoundingClientRect();
        const css = getComputedStyle(button);
        return rect.width === rect.height && parseFloat(css.borderRadius) >= rect.width / 2
          && Math.abs(rect.top - tile.top) <= 4 && Math.abs(rect.right - tile.right) <= 4
          && css.backgroundColor !== "rgba(0, 0, 0, 0)";
      }), `${name} has a filled circular close button on the upper-right corner`);
      await remove.click();
      await remove.waitFor({ state: "detached" });
      assert.equal(await page.getByRole("dialog").count(), 0, "removing an attachment does not open its preview");
    }
    assert.equal(await image.count(), 0);
  };
  await validateDraftLayout();
  await page.setViewportSize({ width: 360, height: 720 });
  const expandedUrl = new URL(page.url());
  expandedUrl.searchParams.set("expanded", "1");
  expandedUrl.searchParams.set("theme", "dark");
  await page.goto(expandedUrl.href);
  await validateDraftLayout();
  await page.setViewportSize({ width: 680, height: 600 });
  await page.getByRole("button", { name: "Save attachments" }).click();
  const attachments = page.getByRole("group", { name: "Message attachments" });
  const pdf = attachments.getByRole("button", { name: "Preview report.pdf" });
  await pdf.waitFor();
  for (const width of [680, 360]) {
    await page.setViewportSize({ width, height: 680 });
    const group = await attachments.boundingBox();
    const bubbleNode = page.locator("[data-duya-user-bubble]");
    const bubble = await bubbleNode.boundingBox();
    assert.equal(await bubbleNode.evaluate(node => getComputedStyle(node).borderTopWidth), "0px");
    assert(group && bubble && group.y + group.height <= bubble.y);
    assert(Math.abs(group.x + group.width - bubble.x - bubble.width) < 2);
  }
  await page.setViewportSize({ width: 680, height: 600 });
  const image = attachments.getByRole("button", { name: "Preview image.png" });
  await image.locator("img").waitFor();
  assert.equal(await image.evaluate(tile => getComputedStyle(tile, "::after").borderTopWidth), "1px");
  await image.click();
  const large = page.getByRole("dialog", { name: "image.png" }).getByRole("img", { name: "image.png" });
  await large.waitFor();
  assert.equal(await large.evaluate(node => node.naturalWidth), 1);
  await page.keyboard.press("Escape");
  const blocks = await page.evaluate(() => window.storedBlocks);
  assert.equal(blocks[0].mimeType, "text/plain");
  const original = await settings.call("config.attachments.get", { actorId: actor_id, id: blocks[0].pdfPreview.sha256 });
  assert.deepEqual(Buffer.from(original.base64, "base64"), fixturePdf());
  const text = await settings.call("config.attachments.get", { actorId: actor_id, id: blocks[0].sha256 });
  assert.match(Buffer.from(text.base64, "base64").toString(), /Rainfall report[\s\S]*Second page/);
  await host.client.channels.send({ actor_id, payload: encodeCodingInput("Review these files", { attachments: blocks }),
    priority: "normal", idempotency_key: "pdf-smoke-message" });
  let recorded;
  for (let i = 0; i < 100 && !recorded; i++) {
    const history = await host.client.actors.entries({ actor_id });
    recorded = history.entries.find(entry => entry.kind === "conversation.user_msg")?.data;
    if (!recorded) await delay(50);
  }
  assert(recorded, "Coding did not persist the user message");
  assert(recorded.content.some(block => block.pdfPreview?.sha256 === blocks[0].pdfPreview.sha256));
  for (let i = 0; i < 100 && !modelRequests.length; i++) await delay(50);
  assert(modelRequests.some(body => body.includes("Rainfall report") && body.includes("Second page")),
    "The shared Model Provider did not send the extracted text upstream");
  assert(modelRequests.every(body => !body.includes(blocks[0].pdfPreview.sha256) && !body.includes(original.base64)),
    "The original PDF must never appear in the model payload");
  await pdf.click();
  const dialog = page.getByRole("dialog", { name: "report.pdf" });
  await dialog.getByRole("button", { name: "Next" }).click();
  await dialog.getByRole("img", { name: "report.pdf, page 2" }).waitFor();
  await page.waitForFunction(() => document.querySelector('canvas[aria-label="report.pdf, page 2"]')?.width > 300);
  await page.keyboard.press("Escape");
  await attachments.getByRole("button", { name: "Preview values.csv" }).click();
  await page.getByRole("cell", { name: "two, cells" }).waitFor();
  await page.keyboard.press("Escape");
  await attachments.getByRole("button", { name: "Preview notes.md" }).click();
  await page.getByRole("heading", { name: "Appendix" }).waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Try scan" }).click();
  await page.getByRole("alert").filter({ hasText: "No searchable text" }).waitFor();
  assert.deepEqual(external, []);
  assert.deepEqual(errors, []);
  console.log("Coding loaded; draft attachments inside the composer at desktop and narrow widths; compact saved PDF reference and preview pages, actor-scoped original+text, scan rejection, Markdown without network requests and CSV preview passed.");
} finally {
  await browser?.close();
  settings?.close();
  await server?.close();
  await host?.dispose();
  if (daemon?.pid && daemon.exitCode === null && daemon.signalCode === null) {
    const exited = once(daemon, "exit");
    daemon.kill("SIGTERM");
    await exited;
  }
  await rm(dataDir, { recursive: true, force: true });
}
