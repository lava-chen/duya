import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { ensureLocalHost, resolveKerneldBinary, type LocalHostHandle } from "@duya/client/host";
import { createLocalWorkspaceBinding } from "@duya/client";
import { resolveCliDistribution } from "../../distribution.js";
import { setTimeout as delay } from "node:timers/promises";

const cli = path.resolve(import.meta.dirname, "../../../dist/index.js");
const suitable = process.platform === "linux" && existsSync("/usr/bin/bwrap") && existsSync(cli) && existsSync(resolveKerneldBinary());
if (!suitable && process.env.DUYA_REQUIRE_MEMORY_HOST_E2E === "1") {
  throw new Error("Memory host E2E requires Linux, bubblewrap, and built CLI/Kernel");
}
const execCli = promisify(execFile);

it.skipIf(!suitable)("isolates concurrent Coding readers and reflects over real closed and parked sessions", async () => {
  const root = await mkdtemp("/var/tmp/duya-memory-host-");
  const dataDir = path.join(root, "host");
  const workspace = path.join(root, "project");
  const unrelated = path.join(root, "other");
  const requests: { tools?: { function?: { name: string } }[]; messages: { role: string; content?: string }[] }[] = [];
  const reflectionActions: unknown[] = [];
  const reflectionRequests: typeof requests = [];
  let holdReflectionRead: (() => Promise<void>) | undefined;
  let holdNext: (() => Promise<void>) | undefined;
  const server = createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "gpt-4o" }] }));
        return;
      }
      const parts: Buffer[] = [];
      for await (const part of req) parts.push(part);
      const body = JSON.parse(Buffer.concat(parts).toString()) as typeof requests[number];
      const reflecting = body.messages.some(m => JSON.stringify(m.content).includes("Available session IDs:"));
      if (reflecting) {
        reflectionRequests.push(body);
        if (JSON.stringify(body.messages).includes("[REDACTED]") && holdReflectionRead) {
          const holdRead = holdReflectionRead;
          holdReflectionRead = undefined;
          await holdRead();
        }
      }
      else requests.push(body);
      const hold = holdNext;
      holdNext = undefined;
      if (hold) await hold();
      const found = body.messages.some(m => m.role === "tool");
      const memoryVisible = body.tools?.some(t => t.function?.name === "memory_page") ?? false;
      const tool = !reflecting && !found && memoryVisible;
      const delta = tool
        ? { role: "assistant", tool_calls: [{ index: 0, id: "mem_read", type: "function",
            function: { name: "memory_page", arguments: JSON.stringify({ topic: "team" }) } }] }
        : { role: "assistant", content: reflecting ? JSON.stringify(reflectionActions.shift()) : "checked" };
      if (reflecting && !(body as { stream?: boolean }).stream) {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          id: "cmpl_reflect", object: "chat.completion", choices: [{ index: 0, message: delta, finish_reason: "stop" }],
        }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const choice of [{ index: 0, delta, finish_reason: null },
        { index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }]) {
        res.write("data: " + JSON.stringify({ id: "cmpl_mem", object: "chat.completion.chunk", choices: [choice] }) + "\n\n");
      }
      res.end("data: [DONE]\n\n");
    } catch {
      res.writeHead(400).end();
    }
  });
  let host: LocalHostHandle | undefined;
  try {
    await Promise.all([mkdir(workspace), mkdir(unrelated), mkdir(path.join(dataDir, "memory"), { recursive: true, mode: 0o700 })]);
    const database = path.join(dataDir, "memory", "alpha.sqlite");
    await writeFile(path.join(dataDir, "memory-projects.json"), JSON.stringify({
      projects: [{ id: "alpha", owner: "test-owner", workspace }, {
        id: "beta", owner: "test-owner", workspace: unrelated,
        auto_dream: { model_profile: "dream-fixture", min_idle_hours: 0, min_interval_hours: 0, min_new_sessions: 1 },
      }],
    }), { mode: 0o600 });
    await new Promise<void>(ok => server.listen(0, "127.0.0.1", ok));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("mock model bind failed");
    const profile = { id: "default", protocol: "openai" as const, upstreamModel: "gpt-4o",
      baseUrl: `http://127.0.0.1:${addr.port}/v1`, apiKey: "test-fixture" };
    const profiles = [profile, { ...profile, id: "dream-fixture" }];
    await writeFile(path.join(dataDir, "models.json"), JSON.stringify({ profiles }));
    await writeFile(path.join(dataDir, "model-services.toml"), `
      [providers.fixture]
      profiles = ["dream-fixture"]
      mode = "auto-start"
      endpoint = "${profile.baseUrl}"
      health_path = "/v1/models"
      command = ["/usr/bin/false"]
      on_exit = "stop"
      startup_timeout_ms = 5000
      load_timeout_ms = 5000
      max_concurrency = 1
    `, { mode: 0o600 });
    const boot = () => ensureLocalHost({ dataDir, ephemeral: true, sandbox: "enforce", profiles });
    const command = async (cwd: string, ...args: string[]) => {
      try {
        return await execCli(process.execPath, [cli, ...args], {
          cwd, env: { ...process.env, DUYA_DATA_DIR: dataDir, TMPDIR: root }, timeout: 25_000,
        });
      } catch (error) {
        const failure = error as Error & { code?: number; signal?: string; stdout?: string; stderr?: string };
        throw new Error(`${failure.message}
Exit: ${failure.code ?? failure.signal}
${failure.stdout ?? ""}
${failure.stderr ?? ""}`);
      }
    };
    const coding = (cwd: string, prompt: string, ...flags: string[]) => command(cwd,
      "run", "--prompt", prompt, "--json", "--cwd", cwd, ...flags);
    const run = (cwd: string, ...flags: string[]) => coding(cwd, "Look up the team convention.", ...flags);
    const actorId = (stdout: string): string =>
      stdout.trim().split("\n").map(line => JSON.parse(line)).find(row => row.actorId).actorId;
    const memory = async (...args: string[]) => JSON.parse((await command(workspace,
      "memory", "--project", "alpha", "--json", ...args)).stdout);
    const publishDir = path.join(dataDir, "memory", "alpha", "published");
    const setRule = (value: string) => memory("rule", "set", "team.convention", value);
    async function readFromNewActor() {
      requests.length = 0;
      const { stdout } = await run(workspace, "--memory-project", "alpha");
      expect(JSON.stringify(requests[0]?.messages.filter(m => m.role === "system"))).toContain("purple canoe");
      expect(JSON.stringify(requests[0]?.messages)).toContain("summary.md is a read-only project map");
      const toolNames = requests[0]?.tools?.map(t => t.function?.name);
      expect(toolNames).toEqual(expect.arrayContaining(["memory_wiki", "memory_page", "memory_note"]));
      expect(toolNames).not.toEqual(expect.arrayContaining(["memory_trace"]));
      expect(toolNames).not.toEqual(expect.arrayContaining(["memory_propose"]));
      const actor = actorId(stdout);
      const { actor: record } = await host!.client.actors.get(actor);
      expect(record.environment?.workspace.roots).toEqual([{ path: workspace, mode: "read_only" }]);
      expect((await host!.client.resources.grants(actor)).grants
        .map(g => g.resource_pattern).sort()).toEqual([expect.stringMatching(/^\/ext\/dreaming-[a-f0-9]{32}\/memory$/), "/fs", "/models/*"]);
      const resource = (record.metadata as { duya_memory_session: { resource: string } }).duya_memory_session.resource;
      expect((await host!.client.resources.list(resource)).resources).toEqual([]);
      // Once the process closes, its private provider and one-shot template are gone.
      await expect.poll(async () => (await host!.client.actors.get(actor)).actor.status,
        { timeout: 4_000, interval: 50 }).toBe("TERMINATED");
    }
    expect(await memory("init")).toMatchObject({ directory: publishDir, entry_count: 0 });
    await setRule("memory marker: purple canoe");
    host = await boot();
    requests.length = 0;
    const hostProfile = await run(workspace, "--memory-project", "alpha", "--profile", "host");
    expect(hostProfile.stderr).toContain("Memory is unavailable for the host security profile.");
    expect(requests[0]?.tools?.map(tool => tool.function?.name)).not.toContain("memory_wiki");
    expect(JSON.stringify(requests[0]?.messages)).not.toContain("purple canoe");
    const hostProfileActor = actorId(hostProfile.stdout);
    expect((await host.client.actors.get(hostProfileActor)).actor.environment?.profile).toBe("host");
    await host.client.actors.kill(hostProfileActor);
    await expect(run(unrelated, "--memory-project", "alpha")).rejects.toThrow("not authorized for this workspace");
    await expect(run(workspace, "--memory-project", "unauthorized")).rejects.toThrow("not uniquely authorized");
    await readFromNewActor();
    requests.length = 0;
    await run(workspace);
    expect(requests[0]?.tools?.map(t => t.function?.name)).not.toContain("memory_page");
    expect(JSON.stringify(requests[0]?.messages)).not.toContain("<project_memory>");
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    holdNext = async () => { entered(); await held; };
    requests.length = 0;
    const first = run(workspace, "--memory-project", "alpha");
    try {
      await Promise.race([ready, first.then(() => { throw new Error("Model did not reach gate"); })]);
      await setRule("memory marker: sea kayak");
      await run(workspace, "--memory-project", "alpha");
      const resources = (await host.client.resources.list("/ext/dreaming-")).resources;
      expect(resources.some(resource => resource.action === "bindings")).toBe(true);
    } finally { release(); }
    await first;
    expect(requests).toHaveLength(4);
    const system = (request: typeof requests[number]) => request.messages.filter(m => m.role === "system" &&
      JSON.stringify(m.content).includes("<project_memory>")).map(m => m.content);
    expect(system(requests[0]!)).toEqual(system(requests[3]!));
    expect(JSON.stringify(system(requests[3]!))).toContain("purple canoe");
    expect(JSON.stringify(system(requests[1]!))).toContain("sea kayak");
    await setRule("memory marker: purple canoe");
    await readFromNewActor(); // releases the previous lease instead of leaving a conflicting prefix
    await host.dispose();
    host = await boot();
    await readFromNewActor(); // re-registers after a real Kernel restart

    // Create real closed Coding actors in the authorized workspace. Reflection
    // uses the actual Kernel protocol, with only its upstream model mocked.
    await memory("revoke", "entry", (await memory("show")).entries[0].entry_id);
    requests.length = 0;
    await run(workspace, "--memory-project", "alpha");
    const emptyMemoryPrompt = JSON.stringify(requests[0]?.messages);
    expect(emptyMemoryPrompt).toContain("<project_memory>");
    expect(emptyMemoryPrompt).toContain("memory_wiki");
    expect(emptyMemoryPrompt).not.toContain("purple canoe");
    const secret = "sk-proj-private-fixture-1234567890";
    const quote = "The isolated test suite completed successfully.";
    const ids: string[] = [];
    const refs: { session_id: string; entry_id: string }[] = [];
    const preview = (sessionIds: string[]) => memory("reflect", "--from-sessions", sessionIds.join(","), "default", "--preview");
    for (let i = 0; i < 3; i++) {
      const spawned = actorId((await coding(workspace, `${quote} Run ${i}. OPENAI_API_KEY=${secret}`)).stdout);
      if (i === 0) await expect(preview([spawned])).rejects.toThrow("is not closed");
      const { entries } = await host.client.actors.entries({ actor_id: spawned, after_seq: 0, limit: 100 });
      const user = entries.find(entry => entry.kind === "conversation.user_msg");
      if (!user) throw new Error("Real Coding user message was not persisted");
      refs.push({ session_id: spawned, entry_id: user.entry_id });
      await host.client.actors.kill(spawned, "close acceptance fixture");
      for (let attempts = 0; attempts < 100; attempts++) {
        if ((await host.client.actors.get(spawned)).actor.status === "TERMINATED") break;
        await delay(25);
      }
      ids.push(spawned);
    }
    // The production idle timer is five minutes. Give just this fixture a shorter
    // lifecycle rather than depending on developer settings or timeouts.
    const dist = await resolveCliDistribution();
    const foreignHarness = dist.harnesses.find(h => h.name === dist.defaultHarnessName)!;
    await host.client.harnesses.register(foreignHarness.name,
      { ...foreignHarness.spec, args: [...foreignHarness.spec.args, "--idle-ms", "1500"] });
    const foreignActor = await host.sessions.createSession({
      harnessSpec: { type: "template", name: foreignHarness.name },
      protocol: dist.defaultProtocol,
      traits: [...dist.defaultTraits],
      environment: createLocalWorkspaceBinding(unrelated),
      grants: dist.grants,
    });
    const foreign = foreignActor.actor_id;
    await host.client.channels.send({ actor_id: foreign, priority: "normal", idempotency_key: "foreign-fixture",
      payload: { kind: "user_msg", content: [{ type: "text", text: quote }] } });
    await expect.poll(async () => (await host!.client.actors.get(foreign)).actor.status,
      { timeout: 8000, interval: 75 }).toBe("PARKED");
    await expect(preview([foreign])).rejects.toThrow("outside the authorized Coding project workspace");
    const manifest = await preview(ids);
    expect(manifest).toMatchObject({ session_count: 3, window_count: 3, redaction_count: 3 });
    expect(reflectionRequests).toHaveLength(0);
    const reflectArgs = ["reflect", "--from-sessions", ids.join(","), "default", "--approve-export"];
    await expect(memory(...reflectArgs, "wrong-digest")).rejects.toThrow("approval digest mismatched");
    expect(reflectionRequests).toHaveLength(0);
    // Kill the controller after one sanitized read has reached the model.
    // No source snapshot may survive in the job or project directories.
    let reachedRead!: () => void;
    let releaseRead!: () => void;
    const atRead = new Promise<void>(ok => { reachedRead = ok; });
    const releaseModel = new Promise<void>(ok => { releaseRead = ok; });
    holdReflectionRead = async () => { reachedRead(); await releaseModel; };
    reflectionActions.push({ action: "read", ...refs[0] });
    const exitedCli = spawn(process.execPath, [
      cli, "memory", "--project", "alpha", "--json", ...reflectArgs, manifest.manifest_digest,
    ], { cwd: workspace, env: { ...process.env, DUYA_DATA_DIR: dataDir, TMPDIR: root } });
    let crashLog = "";
    exitedCli.stdout.resume();
    exitedCli.stderr.on("data", bytes => { crashLog += bytes.toString(); });
    const crash = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(ok =>
      exitedCli.once("close", (code, signal) => ok({ code, signal })));
    try {
      await Promise.race([atRead, crash.then(() => { throw new Error(crashLog); })]);
      exitedCli.kill("SIGKILL");
      expect((await crash).signal).toBe("SIGKILL");
      const reflection = /Reflection Actor: (\S+)/.exec(crashLog)?.[1];
      if (!reflection) throw new Error("Reflection Actor was not identified");
      await host.client.actors.kill(reflection, "clean up crash fixture");
    } finally {
      releaseRead();
      exitedCli.kill("SIGKILL");
    }
    expect(await preview(ids)).toEqual(manifest);
    const jobDirs = (await readdir(root)).filter(name => name.startsWith("dream-reflect-"));
    for (const jobDir of jobDirs) expect(await readdir(path.join(root, jobDir))).toEqual(["p.sock"]);
    expect((await readdir(path.join(dataDir, "memory"), { recursive: true }))
      .filter(name => /staging|rollout|snapshot/i.test(name))).toEqual([]);
    reflectionRequests.length = 0;
    reflectionActions.push(...refs.map(ref => ({ action: "read", ...ref })), {
      action: "finish", claims: [{
        kind: "wiki", key: "wiki.acceptance", category: "convention", value: quote,
        evidence: refs.map(ref => ({ ...ref, quote })), related_keys: [], checks: null,
      }],
    });
    const staged = await memory(...reflectArgs, manifest.manifest_digest);
    expect(reflectionRequests).toHaveLength(4);
    expect(JSON.stringify(reflectionRequests)).toContain("[REDACTED]");
    expect(JSON.stringify(reflectionRequests)).not.toContain(secret);
    expect(await readdir(path.join(publishDir, "wiki"))).toEqual([]);
    const reviewed = await memory("review", staged.candidate_id);
    expect(JSON.stringify(reviewed)).not.toContain(secret);
    await memory("apply", reviewed.candidate_id, reviewed.candidate_digest,
      String(reviewed.base_version), String(reviewed.revocation_epoch));
    const [wiki] = await readdir(path.join(publishDir, "wiki"));
    expect(await readFile(path.join(publishDir, "wiki", wiki!), "utf8")).toContain(refs[0]!.entry_id);
    expect(await readFile(path.join(publishDir, "summary.md"), "utf8")).toContain("wiki.acceptance");
    expect((await readFile(database)).includes(secret)).toBe(false);
    expect((await readdir(path.join(dataDir, "memory", "alpha"))).sort()).toEqual([
      expect.stringMatching(/^\.published-[A-Za-z0-9]{6}$/), "published",
    ]);
    requests.length = 0;
    await run(workspace, "--memory-project", "alpha");
    expect(JSON.stringify(system(requests[0]!))).toContain("wiki.acceptance");
    await memory("revoke", "source", refs[0]!.session_id, refs[0]!.entry_id);
    expect(await readdir(path.join(publishDir, "wiki"))).toEqual([]);
    requests.length = 0;
    await run(workspace, "--memory-project", "alpha");
    expect(JSON.stringify(system(requests[0]!))).not.toContain("wiki.acceptance");

    const beta = async (...args: string[]) => JSON.parse((await command(unrelated,
      "memory", "--project", "beta", "--json", ...args)).stdout);
    await beta("init");
    expect(await beta("auto", "status")).toMatchObject({ enabled: false });
    expect(await beta("auto", "run")).toEqual({ decision: "skip", reason: "disabled" });
    // No other completed foreground fixture should block the Beta check.
    const active = await host.client.actors.list({ status: "ACTIVE" });
    for (const actor of active.actors) {
      if (actor.actor_id !== foreign) await host.client.actors.kill(actor.actor_id, "finished CLI fixture");
    }
    const parked = (await host.client.actors.get(foreign)).actor;
    expect(parked.status).toBe("PARKED");
    const foreignEntries = await host.client.actors.entries({ actor_id: foreign, after_seq: 0, limit: 50 });
    const foreignUser = foreignEntries.entries.find(entry => entry.kind === "conversation.user_msg")!;
    const foreignRef = { session_id: foreign, entry_id: foreignUser.entry_id };
    const betaPublished = path.join(dataDir, "memory", "beta", "published", "summary.md");
    const initial = await readFile(betaPublished, "utf8");
    expect(await beta("auto", "destination")).toMatchObject({ profile: "dream-fixture", available: true, localService: "fixture" });
    await beta("auto", "enable");
    expect(await beta("auto", "run")).toMatchObject({ decision: "skip", reason: "no_increment" });
    const policyFile = path.join(dataDir, "memory-projects.json");
    const policy = JSON.parse(await readFile(policyFile, "utf8"));
    policy.projects[1].memory_contribution = { harnesses: ["duya-coding"] };
    await writeFile(policyFile, JSON.stringify(policy));
    const betaCheck = await beta("auto", "check");
    const busyActors = betaCheck.reason === "foreground_busy" ? await Promise.all([
      host.client.actors.list({ status: "ACTIVE" }), host.client.actors.list({ status: "STARTING" }),
    ]) : undefined;
    expect(betaCheck, JSON.stringify({ betaCheck, busyActors })).toMatchObject({ decision: "eligible", sessions: 1 });
    reflectionRequests.length = 0;
    reflectionActions.push({ action: "read", ...foreignRef }, {
      action: "finish", claims: [{
        kind: "note", key: "acceptance.auto", category: "convention", value: quote,
        evidence: [{ ...foreignRef, quote }], related_keys: [], checks: null,
      }],
    });
    const automatic = await beta("auto", "run");
    expect(automatic).toMatchObject({ decision: "completed", candidate_id: expect.any(String) });
    expect(reflectionRequests).toHaveLength(2);
    expect(await readFile(betaPublished, "utf8")).toBe(initial);
    expect(await beta("auto", "run")).toMatchObject({ decision: "skip", reason: "candidate_pending" });
    const autoCandidate = await beta("review", automatic.candidate_id);
    await beta("apply", autoCandidate.candidate_id, autoCandidate.candidate_digest,
      String(autoCandidate.base_version), String(autoCandidate.revocation_epoch));
    expect(await readFile(betaPublished, "utf8")).toContain("acceptance.auto");
    expect(await beta("auto", "run")).toMatchObject({ decision: "skip", reason: "no_increment" });
    expect(reflectionRequests).toHaveLength(2);

    // A later authorized session makes the real isolated worker inspect an
    // existing note. Its model sees structured keys/refs, not [object Object].
    const publishedBeforeMaintenance = await readFile(betaPublished, "utf8");
    const later = actorId((await coding(unrelated, "Recheck the isolated test suite result.")).stdout);
    const { entries: laterEntries } = await host.client.actors.entries({ actor_id: later, after_seq: 0, limit: 50 });
    const laterUser = laterEntries.find(entry => entry.kind === "conversation.user_msg")!;
    // The completed dialogue is already durable. End this fixture session
    // explicitly instead of waiting for the global idle-park timeout again.
    await host.client.actors.kill(later);
    await expect.poll(async () => (await host!.client.actors.get(later)).actor.status,
      { timeout: 4000, interval: 50 }).toBe("TERMINATED");
    reflectionRequests.length = 0;
    reflectionActions.push({ action: "read", session_id: later, entry_id: laterUser.entry_id },
      { action: "notes", query: "acceptance.auto" }, { action: "finish", claims: [] });
    expect(await beta("auto", "run")).toMatchObject({ decision: "completed", candidate_id: null });
    expect(reflectionRequests).toHaveLength(3);
    const initialMaintenance = JSON.stringify(reflectionRequests[0]!.messages.filter(m => m.role === "user"));
    expect(initialMaintenance).toContain("Optional maintenance target");
    expect(initialMaintenance).toContain("acceptance.auto");
    expect(initialMaintenance).toContain(laterUser.entry_id);
    expect(initialMaintenance).not.toContain("[object Object]");
    expect(JSON.stringify(reflectionRequests[2]!.messages)).toContain("target_digest");
    expect(await readFile(betaPublished, "utf8")).toBe(publishedBeforeMaintenance);

    requests.length = 0;
    await run(unrelated, "--memory-project", "beta");
    expect(JSON.stringify(system(requests[0]!))).toContain("acceptance.auto");
    requests.length = 0;
    await memory("rule", "set", "scope.isolation", "memory marker: alpha workspace only");
    const [alphaRead, betaRead] = await Promise.all([
      run(workspace, "--memory-project", "alpha"),
      run(unrelated, "--memory-project", "beta"),
    ]);
    expect(actorId(alphaRead.stdout)).not.toBe(actorId(betaRead.stdout));
    const projectRequests = requests.map(request => JSON.stringify(system(request)));
    expect(projectRequests.some(message => message.includes("alpha workspace only") && !message.includes("acceptance.auto"))).toBe(true);
    expect(projectRequests.some(message => message.includes("acceptance.auto") && !message.includes("alpha workspace only"))).toBe(true);
    requests.length = 0;
    const preferences = path.join(dataDir, "plugins.json");
    let atForegroundModel!: () => void;
    let resumeForegroundModel!: () => void;
    const foregroundReached = new Promise<void>(resolve => { atForegroundModel = resolve; });
    const foregroundResume = new Promise<void>(resolve => { resumeForegroundModel = resolve; });
    holdNext = async () => { atForegroundModel(); await foregroundResume; };
    const duringDisable = run(workspace, "--memory-project", "alpha");
    try {
      await Promise.race([foregroundReached, duringDisable.then(() => { throw new Error("Memory request never reached the model"); })]);
      expect(JSON.stringify(system(requests[0]!))).toContain("alpha workspace only");
      await writeFile(preferences, JSON.stringify({ disabled: ["builtin:duya-dreaming"] }), { mode: 0o600 });
      resumeForegroundModel();
      await duringDisable;
      expect(requests.length).toBeGreaterThan(1);
      expect(requests.slice(1).every(request => !JSON.stringify(system(request)).includes("alpha workspace only"))).toBe(true);
      expect(requests.slice(1).every(request => !request.tools?.some(tool => tool.function?.name === "memory_page"))).toBe(true);
    } finally {
      resumeForegroundModel();
      await rm(preferences, { force: true });
    }

  } finally {
    await host?.dispose();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
}, 95_000);
