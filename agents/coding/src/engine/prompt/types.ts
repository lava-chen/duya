/** Interaction surface that launched the agent process. */
export type DuyaSurface = "cli" | "tui" | "desktop" | "web";

export interface CodingPromptEnvironment {
  /** Interaction surface used for the opening identity and surface mode guidance. */
  readonly surface: DuyaSurface;
  /**
   * Absolute workspace root / cwd exposed to the model (e.g. "/workspace").
   * Rendered only in L4 `<runtime_context>`, never in the L1+L2 static prefix.
   */
  readonly workspaceRoot?: string;
  /** Shell used by the `/process` capability. Rendered only in L4 `<runtime_context>`. */
  readonly shell?: string;
  /** Host platform reported by the agent process. Rendered only in L4 `<runtime_context>`. */
  readonly platform?: string;
  /** Optional git branch resolved at runtime. Rendered only in L4 `<runtime_context>`. */
  readonly gitBranch?: string;
}

export interface CodingPromptSection {
  /** Tag-safe identifier rendered as `<id>...</id>`. */
  readonly id: string;
  /** Prompt body; empty bodies are skipped during rendering. */
  readonly body: string;
}

export interface CodingSkillEntry {
  readonly name: string;
  readonly description: string;
  readonly location: string;
}

export interface CodingMcpPromptConfig {
  readonly enabled: boolean;
  /** True only when deferred tool discovery (`tool_search`) is active. */
  readonly toolSearch?: boolean;
  /** True only for surfaces with a trusted MCP installation approval handler. */
  readonly installApproval?: boolean;
}

export interface CodingMemoryPromptConfig {
  readonly enabled?: boolean;
  readonly memoryDir: string;
}

export interface CodingSubagentsPromptConfig {
  readonly enabled?: boolean;
  readonly toolName: string;
}

export interface CodingSelfDocsPromptConfig {
  readonly enabled?: boolean;
  readonly docsDir: string;
}

export interface CodingSurfaceModePromptConfig {
  /** True when the active surface hides intermediate tool calls/results and mid-turn text. */
  readonly hidesIntermediateOutput: boolean;
}

/**
 * L2 capability-switch configuration.
 * Disabled or unconfigured capabilities emit zero output.
 */
export interface CodingPromptCapabilities {
  readonly skills?: ReadonlyArray<CodingSkillEntry>;
  readonly mcp?: CodingMcpPromptConfig;
  readonly memory?: CodingMemoryPromptConfig;
  readonly subagents?: CodingSubagentsPromptConfig;
  readonly selfDocs?: CodingSelfDocsPromptConfig;
  readonly surfaceMode?: CodingSurfaceModePromptConfig;
}

/** L3 session-init snapshot of a root project rule file. */
export interface CodingProjectRuleSnapshot {
  readonly path: string;
  readonly content: string;
}

export interface CodingPromptRenderOptions {
  /** L2 capability-switch sections (rendered in fixed order after L1). */
  readonly capabilities?: CodingPromptCapabilities;
  /**
   * Static text appended after L1+L2 sections (within the first cacheable prefix).
   * Only session-level content belongs here; per-turn values such as dates, cwd,
   * or git state must go through L4 runtime notices to keep the KV-cache prefix stable.
   */
  readonly extraSections?: ReadonlyArray<string>;
  /**
   * L3 project rule snapshots loaded once at session initialization.
   * When rendered via `renderCodingSystemPrompt`, appended after L2; when assembled
   * via `renderCodingSystemPromptLayers`, placed in its own layer after L1+L2 so
   * `buildCodingModelRequest` can assign a second `prefix_boundary` cache breakpoint.
   */
  readonly projectRules?: ReadonlyArray<CodingProjectRuleSnapshot>;
}

export interface CodingPromptOptions extends CodingPromptRenderOptions {
  /** Overrides for environment metadata and the surface label. */
  readonly environment?: Partial<CodingPromptEnvironment>;
}

export interface CodingSystemPromptLayers {
  /**
   * L1 global static prefix: opening + default sections only. Byte-identical
   * across actors, surfaces, workspaces and capability configuration, so a
   * cache entry for it is reusable by any actor.
   */
  readonly globalPrefix: string;
  /**
   * L2 session-static prefix: surface identity + capability sections + extra
   * sections. Stable within a session, but varies by surface and workspace.
   */
  readonly sessionPrefix: string;
  /** L1 + L2 session-static system prefix (byte-identical across cwd/date/git changes). */
  readonly staticPrefix: string;
  /** L3 project rules snapshot (empty string when no project rules exist). */
  readonly projectRules: string;
}

export interface CodingRuntimeNoticeInput {
  readonly now: Date;
  readonly cwd?: string;
  readonly os?: string;
  readonly shell?: string;
  readonly gitBranch?: string;
}

export type CodingRuntimeReminderEvent =
  | {
      readonly kind: "date_change";
      readonly date: string;
    }
  | {
      readonly kind: "path_rules";
      readonly path: string;
      readonly content: string;
    }
  | {
      readonly kind: "memory_recall";
      readonly content: string;
    }
  | {
      readonly kind: "hook_feedback";
      readonly hookName: string;
      readonly output: string;
    }
  | {
      readonly kind: "mode_change";
      readonly mode: string;
      readonly constraint?: string;
    };
