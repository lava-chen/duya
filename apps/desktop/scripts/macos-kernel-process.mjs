import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
async function ps(args) {
  try {
    return (await exec("/bin/ps", args, { timeout: 2000, maxBuffer: 1024 * 1024 })).stdout;
  } catch (error) {
    if (error.code === 1 && args.includes("-p") && !error.stderr) return "";
    throw error;
  }
}

/** Read argv only for children of the Electron process from this run. */
export async function ownedMacKernel({ ownerPid, kernelPath, data, psOutput = ps }) {
  if (!Number.isSafeInteger(ownerPid) || ownerPid <= 1) return null;
  // Darwin's ps renders the command without shell quoting; our bootstrap uses
  // exactly these leading argv slots, and the test data path is an isolated,
  // randomly generated directory. Prefix or substring checks alone aren't enough.
  const prefix = `${kernelPath} serve --data-dir ${data} --socket ${data}/kernel.sock --ws-listen 127.0.0.1:0 --ws-token-stdin`;
  const list = (await psOutput(["-axo", "pid=,ppid="])).trim().split("\n");
  const matches = [];
  for (const row of list) {
    const [pidText, ppidText] = row.trim().split(/\s+/);
    const pid = Number(pidText);
    if (!Number.isSafeInteger(pid) || pid <= 1 || Number(ppidText) !== ownerPid) continue;
    // Confirm the parent again when resolving argv, not just in the snapshot list.
    const details = (await psOutput(["-ww", "-p", String(pid), "-o", "ppid=,command="])).trim();
    const split = details.match(/^(\d+)\s+(.*)$/s);
    if (split && Number(split[1]) === ownerPid && split[2] === prefix) matches.push(pid);
  }
  if (matches.length > 1) throw new Error("More than one installed Kernel matches the fixture");
  return matches[0] ?? null;
}

/** Do not signal by process name. The exact parent, binary and fixture state must match. */
export async function probeMacKernel({ kill = false, sendSignal = process.kill, ...parameters }) {
  const pid = await ownedMacKernel(parameters);
  if (!pid || !kill) return pid;
  if (await ownedMacKernel(parameters) !== pid) throw new Error("Installed Kernel identity changed before termination");
  sendSignal(pid, "SIGKILL");
  const deadline = Date.now() + 5000;
  while (await ownedMacKernel(parameters) === pid) {
    if (Date.now() >= deadline) throw new Error("Installed Kernel did not exit after SIGKILL");
    await sleep(50);
  }
  return pid;
}

async function providerSocketFields(pid) {
  try {
    // -p AND -U lists only Unix-domain sockets owned by this exact process.
    return (await exec("/usr/sbin/lsof", ["-nP", "-a", "-p", String(pid), "-U", "-Fn"],
      { timeout: 2000 })).stdout;
  } catch (error) {
    if (error.code === 1 && !error.stderr) return "";
    throw error;
  }
}

export function hasFixtureProviderSocket(fields, paths) {
  return fields.split("\n").some(line => line.startsWith("n") && paths.includes(line.slice(1)));
}

/** The packaged Unix model worker is detached: clean up only this test's verified worker. */
export async function cleanupMacFixtureProvider(data) {
  let metadata;
  try {
    metadata = JSON.parse(await readFile(join(data, "model-provider.json"), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  const pid = metadata.pid;
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("Invalid fixture model worker PID");
  const paths = [data, await realpath(data)].map(value => join(value, "model-provider.sock"));
  if (!hasFixtureProviderSocket(await providerSocketFields(pid), paths)) return;
  // Ask the matched worker to clean up its own socket; don't terminate an unverified process.
  if (!hasFixtureProviderSocket(await providerSocketFields(pid), paths)) return;
  process.kill(pid, "SIGTERM");
  const deadline = Date.now() + 5000;
  while (hasFixtureProviderSocket(await providerSocketFields(pid), paths)) {
    if (Date.now() >= deadline) throw new Error("Fixture model worker did not close its own socket");
    await sleep(50);
  }
}
