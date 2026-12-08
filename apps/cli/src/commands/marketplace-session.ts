import type { CreateSessionInput } from "@duya/plugin/session";

type Mount = NonNullable<CreateSessionInput["mounts"]>[number];

const overlaps = (a: string, b: string) => {
  const left = a.replace(/\/+$/u, "");
  const right = b.replace(/\/+$/u, "");
  return left === right || left.startsWith(right + "/") || right.startsWith(left + "/");
};

/** New local sessions receive the current enabled read-only packs, not existing or remote sessions. */
export async function withMarketplaceSkills(
  input: CreateSessionInput,
  readSkillMounts: () => Promise<readonly Mount[]>,
): Promise<CreateSessionInput> {
  if (input.environment && input.environment.environment.kind !== "local") return input;
  const mounts = input.mounts ?? [];
  const additions = (await readSkillMounts()).filter(mount =>
    !mounts.some(existing => overlaps(existing.virtual_path, mount.virtual_path)));
  return additions.length ? { ...input, mounts: [...mounts, ...additions] } : input;
}
