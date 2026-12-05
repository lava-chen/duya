export {
  DEFAULT_PROJECT_RULE_PATHS,
  loadProjectRuleSnapshots,
  renderCodingProjectRules,
} from "./project-rules.js";
export {
  buildCodingCapabilitySections,
  buildCodingPromptOpening,
  buildCodingSurfaceLine,
  DEFAULT_CODING_PROMPT_SECTIONS,
} from "./sections.js";
export { detectDuyaSurface, surfaceLabel } from "./surface.js";
export {
  renderCodingSystemPrompt,
  renderCodingSystemPromptLayers,
} from "./system-prompt.js";
export {
  buildCodingRuntimeEnv,
  buildCodingRuntimeNotices,
  buildRuntimeReminder,
  buildRuntimeReminders,
  formatRuntimeNotice,
} from "./runtime-notices.js";
export type {
  CodingMemoryPromptConfig,
  CodingMcpPromptConfig,
  CodingProjectRuleSnapshot,
  CodingPromptCapabilities,
  CodingPromptEnvironment,
  CodingPromptOptions,
  CodingPromptRenderOptions,
  CodingPromptSection,
  CodingRuntimeNoticeInput,
  CodingRuntimeReminderEvent,
  CodingSelfDocsPromptConfig,
  CodingSkillEntry,
  CodingSubagentsPromptConfig,
  CodingSurfaceModePromptConfig,
  CodingSystemPromptLayers,
  DuyaSurface,
} from "./types.js";
