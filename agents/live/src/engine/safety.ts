/**
 * Harness-side fail-closed risk classifier.
 *
 * Keyword matching alone cannot guarantee safety (for example, "click the blue button"
 * might still click a payment or deletion button). We therefore enforce:
 * - forbidden: system lockout, credential exfiltration, or out-of-scope app/region.
 * - confirm: sensitive UI elements, destructive intent, terminal submit, OR any
 *   unverified target/region/app where risk cannot be deterministically ruled out.
 * - safe: strictly bounded read/observe OR verified non-sensitive target inside scope.
 */
import type {
  CompactUiNode,
  RegionRect,
  SemanticActionArgs,
  SessionScope,
  WorldStateSnapshot,
} from "../protocol/index.js";

export type SafetyLevel = "safe" | "confirm" | "forbidden";

export interface SafetyClassification {
  readonly level: SafetyLevel;
  readonly reason: string;
}

const FORBIDDEN_PATTERNS = [
  /\/etc\/shadow/i,
  /\.ssh\/id_/i,
  /duya-kerneld/i,
  /kernel\.db/i,
  /rm\s+-rf\s+\//i,
];

const CONFIRM_KEYWORDS = [
  "delete",
  "remove",
  "erase",
  "destroy",
  "send",
  "pay",
  "purchase",
  "checkout",
  "transfer",
  "submit",
  "confirm",
  "sudo ",
  "shutdown",
  "reboot",
  "drop table",
];

const HIGH_RISK_APPS = [
  "gnome-terminal",
  "org.gnome.terminal",
  "org.gnome.console",
  "kitty",
  "alacritty",
  "wezterm",
  "iterm",
  "terminal",
  "powershell",
  "cmd.exe",
  "windowsterminal",
  "1password",
  "bitwarden",
  "keepass",
  "seahorse",
];

const SENSITIVE_ROLES = ["password_text", "password", "secret", "pin_input", "credential"];

function containsConfirmKeyword(text: string | undefined): string | null {
  if (!text) return null;
  const lower = text.toLowerCase();
  return CONFIRM_KEYWORDS.find((kw) => lower.includes(kw)) ?? null;
}

function isNodeSensitive(node: CompactUiNode): boolean {
  if (node.sensitive) return true;
  const role = node.role.toLowerCase();
  if (SENSITIVE_ROLES.some((r) => role.includes(r))) return true;
  return node.states.some((s) => s.toLowerCase() === "sensitive" || s.toLowerCase() === "protected");
}

function rectContainsBbox(rect: RegionRect, bbox: readonly [number, number, number, number]): boolean {
  if (bbox[2] <= 0 || bbox[3] <= 0) return false;
  return (
    bbox[0] >= rect.x &&
    bbox[1] >= rect.y &&
    bbox[0] + bbox[2] <= rect.x + rect.w &&
    bbox[1] + bbox[3] <= rect.y + rect.h
  );
}

function rectContainsRegion(outer: RegionRect, inner: RegionRect): boolean {
  if (outer.display_id && inner.display_id && outer.display_id !== inner.display_id) {
    return false;
  }
  return rectContainsBbox(outer, [inner.x, inner.y, inner.w, inner.h]);
}

export function classifySemanticIntent(input: {
  scope: SessionScope;
  snapshot: WorldStateSnapshot;
  action: SemanticActionArgs;
}): SafetyClassification {
  const { scope, snapshot, action } = input;
  const textToCheck = [action.text, ...(action.keys ?? [])].filter(Boolean).join(" ");
  if (FORBIDDEN_PATTERNS.some((re) => re.test(textToCheck))) {
    return { level: "forbidden", reason: "Matches forbidden system/credential tampering pattern" };
  }

  const activeApp = snapshot.active_app_id;
  if (!activeApp) {
    return { level: "confirm", reason: "Active application cannot be verified (fail-closed)" };
  }

  if (
    scope.allowed_app_ids.length > 0 &&
    !scope.allowed_app_ids.some((a) => a.toLowerCase() === activeApp.toLowerCase())
  ) {
    return {
      level: "forbidden",
      reason: `Active app '${activeApp}' is outside allowed_app_ids scope`,
    };
  }

  if (HIGH_RISK_APPS.some((risk) => activeApp.toLowerCase().includes(risk))) {
    if (
      action.action === "type_text" ||
      (action.action === "press_keys" &&
        (action.keys ?? []).some((k) => ["enter", "return", "kp_enter"].includes(k.toLowerCase())))
    ) {
      return {
        level: "confirm",
        reason: `Submitting or typing in high-risk app '${activeApp}' requires confirmation`,
      };
    }
  }

  const textKw = containsConfirmKeyword(action.text);
  if (textKw) {
    return { level: "confirm", reason: `Action text contains sensitive keyword '${textKw}'` };
  }

  const targetNode = action.target_element_id
    ? snapshot.elements.find((e) => e.element_id === action.target_element_id)
    : action.target_point
      ? snapshot.elements.find((e) => {
          const [px, py] = action.target_point!;
          return (
            px >= e.logical_bbox[0] &&
            px < e.logical_bbox[0] + e.logical_bbox[2] &&
            py >= e.logical_bbox[1] &&
            py < e.logical_bbox[1] + e.logical_bbox[3]
          );
        })
      : undefined;

  if (!targetNode) {
    if (
      action.target_point &&
      scope.allowed_regions.length > 0 &&
      !scope.allowed_regions.some(
        (r) =>
          action.target_point![0] >= r.x &&
          action.target_point![0] < r.x + r.w &&
          action.target_point![1] >= r.y &&
          action.target_point![1] < r.y + r.h,
      )
    ) {
      return { level: "forbidden", reason: "Target point is outside session allowed_regions" };
    }
    return { level: "confirm", reason: "Target UI element is unverified (fail-closed)" };
  }

  if (isNodeSensitive(targetNode)) {
    return {
      level: "confirm",
      reason: `Target element '${targetNode.element_id}' is sensitive`,
    };
  }

  const nameKw = containsConfirmKeyword(targetNode.name);
  if (nameKw) {
    return {
      level: "confirm",
      reason: `Target element label '${targetNode.name}' contains '${nameKw}'`,
    };
  }

  if (
    scope.allowed_regions.length > 0 &&
    !scope.allowed_regions.some((r) => rectContainsBbox(r, targetNode.logical_bbox))
  ) {
    return {
      level: "forbidden",
      reason: `Target element '${targetNode.element_id}' is outside session allowed_regions`,
    };
  }

  return { level: "safe", reason: "Verified non-sensitive element inside session scope" };
}

export function classifyMotorIntent(input: {
  scope: SessionScope;
  snapshot: WorldStateSnapshot;
  instruction: string;
  targetRegion?: RegionRect;
}): SafetyClassification {
  const { scope, snapshot, instruction, targetRegion } = input;
  if (FORBIDDEN_PATTERNS.some((re) => re.test(instruction))) {
    return { level: "forbidden", reason: "Instruction matches forbidden system/credential pattern" };
  }

  const activeApp = snapshot.active_app_id;
  if (!activeApp) {
    return { level: "confirm", reason: "Active application cannot be verified (fail-closed)" };
  }

  if (
    scope.allowed_app_ids.length > 0 &&
    !scope.allowed_app_ids.some((a) => a.toLowerCase() === activeApp.toLowerCase())
  ) {
    return {
      level: "forbidden",
      reason: `Active app '${activeApp}' is outside allowed_app_ids scope`,
    };
  }

  if (HIGH_RISK_APPS.some((risk) => activeApp.toLowerCase().includes(risk))) {
    return {
      level: "confirm",
      reason: `Motor actions inside high-risk app '${activeApp}' require confirmation`,
    };
  }

  const kw = containsConfirmKeyword(instruction);
  if (kw) {
    return { level: "confirm", reason: `Instruction contains sensitive keyword '${kw}'` };
  }

  if (!targetRegion) {
    return {
      level: "confirm",
      reason: "Motor instruction has no verified targetRegion (fail-closed)",
    };
  }

  if (
    scope.allowed_regions.length > 0 &&
    !scope.allowed_regions.some((r) => rectContainsRegion(r, targetRegion))
  ) {
    return { level: "forbidden", reason: "targetRegion exceeds session allowed_regions" };
  }

  return { level: "safe", reason: "Verified bounded targetRegion inside session scope" };
}
