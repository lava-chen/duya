import { setImmediate as tick } from "node:timers/promises";
import { Duplex, PassThrough } from "node:stream";
import { expect, test } from "vitest";
import { linuxOwnedAppControl } from "./linux-app-control";

function fixture() {
  const child = new PassThrough();
  const parent = new PassThrough();
  const endpoint = Duplex.from({ readable: child, writable: parent });
  const control = linuxOwnedAppControl(endpoint);
  const reply = (value: unknown) => child.write(JSON.stringify(value) + "\n");
  return { child, parent, control, reply };
}

test("inherited App control rejects traffic before a valid generation and serializes bounded calls", async () => {
  const { child, parent, control, reply } = fixture();
  try {
    await expect(control.request({ op: "authorize", actorId: "act_owned" })).rejects.toThrow();
    child.write('{"v":1,"epoch":');
    child.write('"test-generation"}\n');
    await tick();
    expect(control.getEpoch()).toBe("test-generation");
    let received: Record<string, unknown> = {};
    parent.once("data", value => { received = JSON.parse(value.toString()); });
    const request = control.request({ op: "authorize", actorId: "act_owned" });
    await expect(control.request({ op: "revoke", actorId: "act_owned" })).rejects.toThrow();
    expect(received).toMatchObject({ v: 1, epoch: "test-generation", id: expect.any(String), op: "authorize", actorId: "act_owned" });
    reply({ v: 1, id: received.id, ok: true, actorId: "act_owned" });
    await expect(request).resolves.toEqual({ actorId: "act_owned" });
  } finally { control.close(); }
});

test("wrong reply, malformed hello and oversized message invalidate private control", async () => {
  const a = fixture();
  a.reply({ v: 1, epoch: "good" });
  await tick();
  const request = a.control.request({ op: "authorize", actorId: "act_owned" });
  a.reply({ v: 1, id: "not-expected", ok: true, actorId: "act_owned" });
  await expect(request).rejects.toThrow("closed");
  expect(a.control.getEpoch()).toBeUndefined();
  for (const bad of ['{"v":2,"epoch":"good"}\n', "x".repeat(8193), '{"v":1,"epoch":"first"}\n{"v":1,"epoch":"again"}\n']) {
    const b = fixture();
    b.child.write(bad);
    await tick();
    expect(b.control.getEpoch()).toBeUndefined();
    await expect(b.control.request({ op: "admit" })).rejects.toThrow();
  }
});

test("accepts only its exact scoped App event page fields", async () => {
  const { parent, control, reply } = fixture();
  try {
    reply({ v: 1, epoch: "epoch" });
    await tick();
    let received: Record<string, unknown> = {};
    parent.on("data", value => { received = JSON.parse(value.toString()); });
    const good = control.request({ op: "poll", actorId: "act_owned", after: 3 });
    reply({ v: 1, id: received.id, ok: true, actorId: "act_owned", next: 4, events: [{ name: "study.accepted", data: null }] });
    await expect(good).resolves.toEqual({ actorId: "act_owned", page: { next: 4, events: [{ name: "study.accepted", data: null }] } });
    const bad = control.request({ op: "poll", actorId: "act_owned", after: 4 });
    reply({ v: 1, id: received.id, ok: true, actorId: "act_owned", next: 5, events: [{ name: "study.accepted" }] });
    await expect(bad).rejects.toThrow("closed");
  } finally { control.close(); }
});
