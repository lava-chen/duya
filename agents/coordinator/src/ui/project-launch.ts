import { buildAgentSessionGrants, parsePluginManifest, resolveContractBindings } from "@duya/plugin";
import type { HostLocalEnvironmentPreset, HostContext } from "@duya/ui";
import type { CreateSessionInput, SessionSummary } from "@duya/plugin/session";
import { isWorkerModelProfile } from "../worker-model-profile.js";
import rawManifest from "../../duya-plugin.json" with { type: "json" };

const manifest = parsePluginManifest(rawManifest);
const localPlan = resolveContractBindings({ plugins: [{ manifest, source: "bundled", pluginDir: "" }] }).plan;
export const coordinatorProtocol = manifest.agent!.protocol!.id;

export type ProjectWorkspace = { path: string; preset?: HostLocalEnvironmentPreset };

export const projectIcons = [
  ["plugin", "Box", "方块"], ["folder", "Folder", "文件夹"], ["check", "Check", "勾选"],
  ["coding", "Code", "代码"], ["branch", "Branch", "分支"], ["files", "Document", "文档"],
  ["pin", "Pin", "图钉"], ["hub", "Grid", "网格"], ["terminal", "Terminal", "终端"],
  ["models", "Chip", "芯片"], ["backgroundTasks", "Tasks", "任务"], ["settings", "Gear", "设置"],
] as const;
export const projectColors = [
  ["neutral", "Gray", "灰色"], ["green", "Green", "绿色"], ["teal", "Teal", "青色"],
  ["blue", "Blue", "蓝色"], ["purple", "Purple", "紫色"], ["pink", "Pink", "粉色"],
  ["orange", "Orange", "橙色"], ["amber", "Amber", "琥珀色"], ["red", "Red", "红色"],
] as const;
export type ProjectStyle = { icon: typeof projectIcons[number][0]; color: typeof projectColors[number][0] };

export function readProjectStyle(value: unknown): ProjectStyle | null {
  if (!value || typeof value !== "object") return null;
  const { icon, color } = value as Partial<ProjectStyle>;
  return icon && color && projectIcons.some(([id]) => id === icon) && projectColors.some(([id]) => id === color)
    ? { icon, color } : null;
}

export function coordinatorProjects(sessions: SessionSummary[]): SessionSummary[] {
  return sessions.filter(session => session.protocol === coordinatorProtocol && session.parentActorId == null);
}

export function workspaceName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

export const terminalProjectStatus = (status: string | null | undefined): boolean =>
  status === "FAILED" || status === "TERMINATED";

export function activeProjectForWorkspace(projects: readonly SessionSummary[], path: string): SessionSummary | undefined {
  return projects.find(project => !terminalProjectStatus(project.status) && sameWorkspace(project.workspace, path));
}

export function sameWorkspace(a: string | null, b: string): boolean {
  const normalize = (path: string) => path.replace(/\\/g, "/").replace(/\/+$/u, "") || "/";
  return a !== null && normalize(a) === normalize(b);
}

export function buildProjectLaunch(
  host: Pick<HostContext, "sessions" | "contractPlan">, workspace: ProjectWorkspace, title: string, requestId: string, appearance?: ProjectStyle, workerProfiles: readonly string[] = [], defaultWorkerProfile?: string,
): CreateSessionInput {
  const { path, preset } = workspace;
  const environment = host.sessions.workspaceBinding(path, "workspace");
  if (preset) {
    const root = preset.roots.find(item => item.path === path);
    if (!root || root.mode !== "read_write" || preset.cwd !== path) throw new Error("Workspace requires a writable working directory.");
    environment.workspace.roots = [root, ...preset.roots.filter(item => item.path !== path)];
    environment.overrides.env_vars = { ...preset.envVars };
  }
  // Only grant resolved slots, not an implementation name guessed from the UI.
  const grants = buildAgentSessionGrants(manifest, host.contractPlan ?? localPlan, {
    defaultResourcePolicy: "ask",
    resourcePolicies: { "/fs": "allow", "/actors": "allow" },
  });
  const extraProfiles = [...new Set(workerProfiles)].filter(id => id !== "default");
  if (extraProfiles.length > 8 || extraProfiles.some(id => !isWorkerModelProfile(id))) {
    throw new Error("Choose up to eight valid Worker model profiles.");
  }
  const ownModelRule = grants.find(rule=>rule.resource_pattern==="/models/default");
  if (ownModelRule) for (const id of extraProfiles) grants.push({
    ...ownModelRule, resource_pattern:`/models/${id}`, actions:["complete"],
  });
  const defaultWorker = defaultWorkerProfile && extraProfiles.includes(defaultWorkerProfile)
    ? defaultWorkerProfile : undefined;
  return {
    harnessSpec: { type: "template", name: manifest.agent!.harnessName ?? manifest.agent!.name },
    protocol: coordinatorProtocol,
    traits: [...(manifest.agent!.protocol!.traits ?? [])],
    environment,
    mounts: [{ virtual_path: "/workspace", host_path: path, mode: "read_write" }],
    grants,
    metadata: {
      title: title.trim(),
      ...(appearance && (appearance.icon !== "plugin" || appearance.color !== "neutral") ? { coordinatorAppearance: appearance } : {}),
      ...(defaultWorker ? { defaultWorkerModelProfile: defaultWorker } : {}),
    },
    idempotencyKey: `coordinator-project:${requestId}`,
  };
}
