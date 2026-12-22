import { z } from "zod";

export interface ProjectRoleDefinition {
  name: string;
  description: string;
  instructions: string;
  slot: "coding_worker" | "reviewer";
  scope: "read_only" | "worktree";
  nicknameCandidates?: string[];
  preferredModelProfile?: string;
}

const ROLE_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,47}$/;

const projectRoleSchema = z
  .object({
    name: z.string().trim().regex(ROLE_NAME_PATTERN, "Role name must match ^[a-z][a-z0-9_-]{0,47}$"),
    description: z.string().trim().min(1).max(400),
    instructions: z.string().trim().min(1).max(16_000),
    slot: z.enum(["coding_worker", "reviewer"]),
    scope: z.enum(["read_only", "worktree"]),
    nicknameCandidates: z.array(z.string().trim().min(1).max(48)).max(16).optional(),
    preferredModelProfile: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

const projectRoleListSchema = z
  .array(projectRoleSchema)
  .max(32)
  .superRefine((roles, ctx) => {
    const seenNames = new Set<string>();
    for (let i = 0; i < roles.length; i++) {
      const role = roles[i];
      const normalizedName = role.name.toLowerCase();
      if (seenNames.has(normalizedName)) {
        ctx.addIssue({
          code: "custom",
          path: [i, "name"],
          message: `Duplicate project role name: ${role.name}`,
        });
      } else {
        seenNames.add(normalizedName);
      }

      // Reviewers must stay read-only so declarative config cannot widen their write authority.
      if (role.slot === "reviewer" && role.scope === "worktree") {
        ctx.addIssue({
          code: "custom",
          path: [i, "scope"],
          message: `Role '${role.name}' with slot 'reviewer' cannot declare scope 'worktree'; capability ceiling is 'read_only'.`,
        });
      }
    }
  });

/**
 * Parses and validates declarative project role definitions, enforcing strict
 * field bounds, unique role names (case-insensitive), and slot capability ceilings.
 */
export function parseProjectRoleConfigs(raw: unknown): ProjectRoleDefinition[] {
  return projectRoleListSchema.parse(raw);
}

/**
 * Finds a role definition by name (case-insensitive).
 */
export function resolveProjectRole(
  roles: readonly ProjectRoleDefinition[],
  name: string,
): ProjectRoleDefinition | undefined {
  const target = name.trim().toLowerCase();
  if (!target) return undefined;
  return roles.find((role) => role.name.toLowerCase() === target);
}
