import type { ProcessJobSession } from "../../extensions/types";

export type Jobs = NonNullable<ProcessJobSession["processJobs"]>;
const REQUEST_TIMEOUT = 10_000;

export function jobRequest<T>(request: () => Promise<T>, zh: boolean): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    Promise.resolve().then(request),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(zh ? "等待内核响应超时。" : "Timed out waiting for the Kernel.")), REQUEST_TIMEOUT);
    }),
  ]).finally(() => clearTimeout(timer));
}

const actions = new WeakMap<Jobs, Map<string, Promise<void>>>();

export function requestJobAction(jobs: Jobs, jobId: string, action: "cancel" | "detach", zh: boolean): Promise<void> {
  let pending = actions.get(jobs);
  if (!pending) actions.set(jobs, pending = new Map());
  if (pending.has(jobId)) return Promise.reject(new Error(zh ? "正在处理此任务的另一项请求。" : "Another request for this task is in progress."));
  const active = pending;
  const request = jobRequest(() => jobs[action](jobId), zh).finally(() => active.delete(jobId));
  pending.set(jobId, request);
  return request;
}

