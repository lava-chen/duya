import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { connectHarness } from "../../../sdk/typescript/packages/harness-sdk/index.mjs";
import { createBashTool, createBashStatusTool, createBashStopTool, createBashWaitTool, normalizeBashReply } from "../../../agents/coding/dist/engine/tools/bash.js";
import { resolveCodingProcessResult } from "../../../agents/coding/dist/engine/loop/process-inbox.js";
import { applyCodingOutputLimit } from "../../../agents/coding/dist/engine/tools/output-limit.js";
import { actionsByName } from "../../../agents/coordinator/dist/engine/native-tools.js";

const kernel = await connectHarness();
const boot = await kernel.bootstrap();
const msg = await kernel.receive();
const rt = {
  kernel, abortSignal: new AbortController().signal,
  async readEntries() { return []; },
  async commit() {},
  fs: { write() { assert.fail("Shell output must not be written to the workspace"); } },
};
const exec = (tool, input, id) => tool.execute(input, { idempotencyKey: id, kernel });
const cmd = "printf 'BEGIN\\n'; /usr/bin/awk 'BEGIN {for (i=0;i<150000;i++) print \"0123456789\"}'; printf 'TRUE_TAIL\\n'; printf 'ERROR_TAIL\\n' >&2; exit 17";
const bash = createBashTool();
const mode = msg.payload.mode;

async function resolvedShell(name, input, raw) {
  const result = { toolCallId: name, toolName: name, ...raw };
  await resolveCodingProcessResult(rt, result, input);
  return applyCodingOutputLimit(result, rt);
}

async function finish(kind, data) {
  const id = kind + "-" + kernel.actorId;
  await kernel.commit({expectedCheckpointSeq:boot.checkpoint?.cp_seq ?? 0,ackedSeqs:[msg.seq],terminal:true,
    headEntryId:id,appendEntries:[{entry_id:id,parent_id:null,kind,data}]});
  await kernel.close();
}

if (mode === "notify" || boot.checkpoint?.control_state?.notificationJob) {
  const id = boot.checkpoint?.control_state?.notificationJob;
  if (id) {
    assert.equal(msg.sender.kind,"system");
    assert.equal(msg.sender.id,"kernel");
    assert.equal(msg.payload.kind,"process_job_exited");
    assert.equal(msg.payload.job_id,id);
    assert.equal(msg.idempotency_key,`process_job_exited:${id}`);
    assert.equal(msg.payload.status,"failed");
    assert.equal(msg.payload.result.exit_code,19);
    await finish("shell.notification",{ jobId:id, exit:msg.payload.result.exit_code });
  } else {
    const job = await exec(bash,{command:"sleep 0.7; exit 19",background:true},"notify");
    const ret = await kernel.park({expectedCheckpointSeq:0,ackedSeqs:[msg.seq],
      controlState:{notificationJob:job.output.job_id}});
    assert.equal(ret.parked,true);
    await kernel.close();
  }
} else if (mode === "foreign") {
  const id = msg.payload.targetJob;
  await assert.rejects(kernel.readProcessJob(id,0), /not found/i);
  await assert.rejects(kernel.cancelProcessJob(id), /not found/i);
  const wait = await exec(createBashWaitTool(), { job_id:id }, "foreign-wait");
  assert.equal(wait.kind,"done");
  assert.equal(wait.ok,false);
  assert.match(wait.error,/not found/i);
  await finish("shell.foreign", { readDenied:true, stopDenied:true, waitDenied:true });
} else if (mode === "approve" || mode === "deny" || boot.checkpoint?.control_state?.approval) {
  const pending = boot.checkpoint?.control_state?.approval;
  if (!pending) {
    const file = mode === "approve" ? "approved-marker" : "denied-marker";
    const input = {command:`printf exactly-once >> ${file}`,waitMs:5000};
    const first = await exec(bash,input,"permission");
    assert.equal(first.kind,"trap_pending");
    await kernel.park({
      expectedCheckpointSeq:0, ackedSeqs:[msg.seq],
      controlState:{approval:{input,mode}},
      waitTraps:{trap_ids:[first.trapId],mode:"all"},
    });
    await kernel.close();
  } else {
    assert.equal(msg.payload.kind,"trap_resolved");
    if (pending.mode === "approve") {
      const a = await exec(bash,pending.input,"permission");
      const result = await resolvedShell("bash",pending.input,a);
      assert.equal(result.ok,true);
      const again = await exec(bash,pending.input,"permission");
      assert.equal(again.output.job_id,a.output.job_id);
    } else {
      const denied = await exec(bash,pending.input,"permission");
      assert.equal(denied.ok,false);
      assert.equal(denied.output.status,"denied");
    }
    await finish("shell.approval",{ mode:pending.mode, decision:msg.payload.decision });
  }
} else if (mode === "restart") {
  const job = await exec(bash, { command: "printf once >> restart-marker; sleep 20", background: true }, "restart");
  await kernel.commit({
    expectedCheckpointSeq: 0, ackedSeqs: [msg.seq],
    appendEntries: [{ entry_id: "job-" + kernel.actorId, parent_id: null, kind: "shell.job", data: job.output }],
    headEntryId: "job-" + kernel.actorId,
  });
  await kernel.park({ expectedCheckpointSeq: 1 });
  await kernel.close();
} else {
  const input = {command:cmd, waitMs:5_000};
  const foreground = await resolvedShell("bash", input, await exec(bash, input, "foreground"));
  assert.equal(foreground.ok, false);
  assert.equal(foreground.output.exit_code, 17);
  assert.equal(foreground.output.output_truncated, true);
  assert.match(foreground.output.stdout, /TRUE_TAIL/);
  assert.match(foreground.output.stderr, /ERROR_TAIL/);
  assert.ok(JSON.stringify(foreground.output).length < 5400);
  assert.equal(foreground.offloadedPath, undefined);
  const empty = await resolvedShell("bash",{},await exec(bash,{command:":"},"empty"));
  assert.equal(empty.ok,true);
  assert.equal(empty.output.stdout,"");
  assert.equal(empty.output.stderr,"");
  assert.equal(empty.output.output_truncated,false);
  const small = {command:"printf '短输出🙂\\n'; printf '独立错误流\\n' >&2"};
  const exact = await resolvedShell("bash",small,await exec(bash,small,"small"));
  assert.equal(exact.output.stdout,"短输出🙂\n");
  assert.equal(exact.output.stderr,"独立错误流\n");
  const timeout = {command:"printf 'started'; sleep 4",timeoutMs:300,waitMs:4000};
  const timed = await resolvedShell("bash",timeout,await exec(bash,timeout,"timeout"));
  assert.equal(timed.ok,false);
  assert.equal(timed.output.status,"timed_out");
  assert.equal(timed.output.exit_code,null);
  assert.equal(timed.output.stdout,"started");
  if (mode === "sandbox") {
    const coordinator = actionsByName.get("run_shell");
    const output = await coordinator.run(input, {conn:kernel,key:"coordinator"});
    const result = await resolvedShell("run_shell", input, normalizeBashReply(output));
    assert.equal(result.output.exit_code, 17);
    assert.match(result.output.stdout, /TRUE_TAIL/);
    assert.match(result.output.stderr, /ERROR_TAIL/);

    const launch = await exec(bash, {command:"printf EARLY_ERROR >&2; " + cmd, background:true}, "background");
    const id = launch.output.job_id;
    const status = createBashStatusTool();
    let page;
    for (let i=0; i<100; i++) {
      page = (await exec(status,{job_id:id}, "poll")).output;
      if (page.status !== "running") break;
      await delay(25);
    }
    assert.equal(page.result.exit_code, 17);
    assert.equal(page.log_gap, true);
    assert.match(page.terminal_preview.stderr_tail, /EARLY_ERROR/);
    let text = "";
    for (let i=0; i<100; i++) {
      text += page.chunks.map(chunk=>chunk.text).join("");
      const next = (await exec(status,{job_id:id,cursor:page.next_seq}, "read")).output;
      if (next.next_seq === page.next_seq) break;
      page = next;
    }
    assert.match(text, /TRUE_TAIL/);
    assert.match(text, /ERROR_TAIL/);

    const slow = {command:"(sleep 1.3; printf leaked > child-leak-marker) & printf ready; wait", waitMs:0};
    const issued = await exec(bash,slow,"once");
    const yielded = await resolvedShell("bash",slow,issued);
    assert.equal(yielded.output.yielded,true);
    // Prove that the child has actually been spawned before testing cancellation.
    let ready = false;
    for(let i=0;i<100;i++){
      const page=await kernel.readProcessJob(issued.output.job_id,0);
      if(page.chunks.some(chunk=>chunk.text.includes("ready"))) {ready=true;break;}
      await delay(10);
    }
    assert.equal(ready,true);
    const replay = await exec(bash,slow,"once");
    assert.equal(replay.output.job_id,issued.output.job_id);
    await exec(createBashStopTool(),{job_id:issued.output.job_id},"stop");
    let last;
    for(let i=0;i<100;i++){
      last=await kernel.readProcessJob(issued.output.job_id,0);
      if(last.status!=="running") break;
      await delay(20);
    }
    assert.equal(last.status,"cancelled");
  }
  const id="shell-result-"+kernel.actorId;
  await kernel.commit({expectedCheckpointSeq:0,ackedSeqs:[msg.seq],terminal:true,
    headEntryId:id,appendEntries:[{entry_id:id,parent_id:null,kind:"shell.result",data:{mode,passed:true}}]});
  await kernel.close();
}
