import type { CoordinatorSessionProjection } from "../presentation.js";

const threadPrefix = "duya-thread:";

export function resolveThreadLink(
  href: string,
  project: CoordinatorSessionProjection | null,
  open: (actorId: string, jobId: string) => void,
): (() => void) | null | undefined {
  if (!href.toLowerCase().startsWith(threadPrefix)) return undefined;
  const match = /^duya-thread:([a-zA-Z0-9_.:-]{1,160})\/([a-zA-Z0-9_.:-]{1,160})$/u.exec(href);
  if (!project?.native || !match) return null;
  const [, actorId, jobId] = match;
  if (!Object.hasOwn(project.agents, actorId) || !project.agents[actorId]?.jobs?.some(job => job.jobId === jobId)) return null;
  return () => open(actorId, jobId);
}
