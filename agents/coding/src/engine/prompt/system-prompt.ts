import { renderCodingProjectRules } from "./project-rules.js";
import {
  buildCodingCapabilitySections,
  buildCodingPromptOpening,
  buildCodingSurfaceLine,
  DEFAULT_CODING_PROMPT_SECTIONS,
} from "./sections.js";
import type {
  CodingPromptEnvironment,
  CodingPromptRenderOptions,
  CodingPromptSection,
  CodingSystemPromptLayers,
} from "./types.js";

function renderSection(section: CodingPromptSection): string {
  const body = section.body.trim();
  return body.length > 0 ? `<${section.id}>\n${body}\n</${section.id}>` : "";
}

/**
 * Renders L1 (global prefix), L2 (session prefix) and L3 (project rules
 * snapshot) separately so request assembly can place independent cache
 * breakpoints: the global prefix is byte-identical across actors and can be
 * reused by any of them, while the session prefix carries the surface
 * identity and per-workspace capability configuration.
 *
 * Performs no I/O and never reads clock, `cwd`, or git state.
 */
export function renderCodingSystemPromptLayers(
  env: CodingPromptEnvironment,
  options: CodingPromptRenderOptions = {},
): CodingSystemPromptLayers {
  const globalParts: string[] = [buildCodingPromptOpening(env)];

  for (const section of DEFAULT_CODING_PROMPT_SECTIONS) {
    const rendered = renderSection(section);
    if (rendered.length > 0) globalParts.push(rendered);
  }

  const sessionParts: string[] = [buildCodingSurfaceLine(env)];

  for (const section of buildCodingCapabilitySections(options.capabilities)) {
    const rendered = renderSection(section);
    if (rendered.length > 0) sessionParts.push(rendered);
  }

  for (const extra of options.extraSections ?? []) {
    const trimmed = extra.trim();
    if (trimmed.length > 0) sessionParts.push(trimmed);
  }

  const projectRules = renderCodingProjectRules(options.projectRules ?? []);
  return {
    globalPrefix: globalParts.join("\n\n"),
    sessionPrefix: sessionParts.join("\n\n"),
    staticPrefix: [...globalParts, ...sessionParts].join("\n\n"),
    projectRules,
  };
}

/**
 * Deterministic renderer for the coding agent system prompt (L1 + L2 + optional L3).
 * Performs no I/O and never reads clock, `cwd`, or process state; callers resolve
 * `CodingPromptEnvironment` and `CodingPromptRenderOptions` before calling.
 */
export function renderCodingSystemPrompt(
  env: CodingPromptEnvironment,
  options: CodingPromptRenderOptions = {},
): string {
  const layers = renderCodingSystemPromptLayers(env, options);
  return layers.projectRules.length > 0
    ? `${layers.staticPrefix}\n\n${layers.projectRules}`
    : layers.staticPrefix;
}
