#!/usr/bin/env node
/**
 * Extract the system prompts that coding agents store in their session JSONL
 * files, deduplicated by content.
 *
 * Formats handled:
 *   pi          ~/.pi/agent/sessions/**\/*.jsonl
 *               message.role === "system" with a `sections` object
 *   claude-code ~/.claude/projects/**\/*.jsonl
 *               api-request-shape.shape.system text blocks
 *   codex       ~/.codex/sessions/**\/*.jsonl
 *               session_meta.payload.base_instructions.text
 *
 * pi and Codex also get source-derived prompts: pi from its system-prompt.ts
 * builder, Codex from the per-model templates in models-manager/models.json.
 * Those source versions take priority for the `*.latest.md` shortcuts.
 *
 * Output goes to a local scratch directory (gitignored `tmp/` by default) so
 * prompts that embed CLAUDE.md / AGENTS.md content never reach the repo.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, globSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const home = homedir();
const repoRoot = fileURLToPath(new URL('../', import.meta.url));

const AGENTS = {
  pi: { root: join(home, '.pi/agent/sessions') },
  'claude-code': { root: join(home, '.claude/projects') },
  codex: { root: join(home, '.codex/sessions') },
  'grok-build': { root: null },
};

// pi and Codex define their prompts in source; prefer that over session snapshots.
const PI_SOURCE_ROOT = '/home/lavachen/Projects/pi';
const PI_DEFAULT_TOOLS = ['read', 'bash', 'edit', 'write'];
const CODEX_SOURCE_ROOT = '/home/lavachen/Projects/codex';
const GROK_SOURCE_ROOT = '/home/lavachen/Projects/grok-build';

const AGENT_TITLES = {
  pi: 'pi',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  'grok-build': 'Grok Build',
};

const CATEGORY_LABELS = {
  main: '主会话',
  subagent: '子代理',
  system: '系统提示',
  source: '源码默认提示',
  'source-model': '源码模型提示',
  'source-subagent': '源码子代理提示',
};

const CLAUDE_PLATFORMS = {
  cli: 'CLI',
  'claude-desktop-3p': 'Claude Desktop',
};

function walkJsonl(root) {
  if (!root || !existsSync(root)) return [];
  return globSync('**/*.jsonl', { cwd: root }).map((p) => join(root, p));
}

function hashText(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function toIso(value) {
  if (typeof value === 'number') {
    // pi stores epoch milliseconds on some records.
    const ms = value < 1e12 ? value * 1000 : value;
    return new Date(ms).toISOString();
  }
  if (typeof value === 'string' && value) {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  return null;
}

function normalizeText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .filter((block) => block && typeof block === 'object' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n\n');
  }
  return '';
}

function parseJsonLines(path, onRecord) {
  let content;
  try {
    content = readFileSync(path, 'utf8');
  } catch {
    return;
  }
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    onRecord(record);
  }
}

function newMeta() {
  return {
    occurrences: 0,
    sessionFiles: new Set(),
    versions: new Set(),
    models: new Set(),
    platforms: new Set(),
    categories: new Set(),
    firstSeen: null,
    lastSeen: null,
    sectionNames: null,
  };
}

function createVariant(agent, text) {
  const trimmed = text.trim();
  if (!trimmed) return null;
  return { agent, hash: hashText(trimmed), text: trimmed, meta: newMeta() };
}

function recordVariant(variants, variant, source) {
  const existing = variants.get(variant.hash);
  const target = existing ?? variant;
  if (!existing) variants.set(variant.hash, variant);

  target.meta.occurrences += 1;
  target.meta.sessionFiles.add(source.file);
  if (source.version) target.meta.versions.add(source.version);
  for (const model of source.models ?? []) target.meta.models.add(model);
  if (source.platform) target.meta.platforms.add(source.platform);
  if (source.category) target.meta.categories.add(source.category);
  if (source.sectionNames) target.meta.sectionNames = source.sectionNames;
  if (source.seenAt) {
    if (!target.meta.firstSeen || source.seenAt < target.meta.firstSeen) target.meta.firstSeen = source.seenAt;
    if (!target.meta.lastSeen || source.seenAt > target.meta.lastSeen) target.meta.lastSeen = source.seenAt;
  }
}

function extractPi(file, variants) {
  let currentModel = null;

  parseJsonLines(file, (record) => {
    if (record.type === 'model_change' && typeof record.modelId === 'string') {
      currentModel = record.modelId;
      return;
    }
    if (record.type !== 'message') return;
    const message = record.message ?? {};
    if (message.role !== 'system') return;

    const sections = message.sections && typeof message.sections === 'object' ? message.sections : {};
    const sectionNames = Object.keys(sections);
    const body = sectionNames
      .map((name) => normalizeText(sections[name]).trim())
      .filter(Boolean)
      .join('\n\n');
    const text = [normalizeText(message.content).trim(), body].filter(Boolean).join('\n\n');
    const variant = createVariant('pi', text);
    if (!variant) return;

    // pi writes its own release path into the docs section.
    const docs = normalizeText(sections.docs);
    const version = /releases\/([^/]+)\//.exec(docs)?.[1] ?? null;

    recordVariant(variants, variant, {
      file,
      seenAt: toIso(message.timestamp) ?? toIso(record.timestamp),
      version,
      models: [message.model ?? currentModel].filter(Boolean),
      platform: 'CLI/TUI',
      category: 'system',
      sectionNames,
    });
  });
}

function extractClaudeCode(file, variants) {
  const category = file.includes('/subagents/') ? 'subagent' : 'main';
  const shapes = [];
  const modelsByShape = new Map();
  const context = { entrypoint: null };

  parseJsonLines(file, (record) => {
    if (typeof record.entrypoint === 'string') context.entrypoint = record.entrypoint;
    if (record.type === 'api-request-shape') {
      shapes.push({ record, entrypoint: context.entrypoint });
      return;
    }
    if (record.type !== 'api-request') return;
    const model = record.params?.model;
    if (!record.shapeHash || typeof model !== 'string') return;
    if (!modelsByShape.has(record.shapeHash)) modelsByShape.set(record.shapeHash, new Set());
    modelsByShape.get(record.shapeHash).add(model);
  });

  for (const { record, entrypoint } of shapes) {
    const variant = createVariant('claude-code', normalizeText(record.shape?.system));
    if (!variant) continue;
    recordVariant(variants, variant, {
      file,
      seenAt: toIso(record.timestamp),
      version: record.version ?? null,
      models: [...(modelsByShape.get(record.shapeHash) ?? [])],
      platform: CLAUDE_PLATFORMS[entrypoint] ?? entrypoint,
      category,
    });
  }
}

function extractCodex(file, variants) {
  parseJsonLines(file, (record) => {
    if (record.type !== 'session_meta') return;
    const payload = record.payload ?? {};
    const base = payload.base_instructions;
    if (!base || typeof base.text !== 'string') return;

    const variant = createVariant('codex', base.text);
    if (!variant) return;
    const threadSource = payload.thread_source;
    recordVariant(variants, variant, {
      file,
      seenAt: toIso(record.timestamp) ?? toIso(payload.timestamp),
      version: payload.cli_version ?? null,
      models: [base.provenance?.model].filter(Boolean),
      platform: payload.originator ?? null,
      category: threadSource === 'user' ? 'main' : threadSource === 'subagent' ? 'subagent' : null,
    });
  });
}

function extractQuotedStrings(source) {
  return [...source.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((match) => JSON.parse(`"${match[1]}"`));
}

function readToolContribution(repoRoot, tool) {
  const file = join(repoRoot, 'packages/coding-agent/src/core/tools', `${tool}.ts`);
  if (!existsSync(file)) return null;
  const source = readFileSync(file, 'utf8');
  const object = /export const \w+ToolSystemPromptContribution = \{([\s\S]*?)\} as const;/.exec(source)?.[1];
  if (!object) return null;
  const snippet = /snippet:\s*"((?:[^"\\]|\\.)*)"/.exec(object)?.[1];
  // Slice from `guidelines:` instead of matching brackets so guideline text
  // containing `]` (e.g. edits[].oldText) is not truncated.
  const guidelineIndex = object.indexOf('guidelines:');
  const guidelineBlock = guidelineIndex >= 0 ? object.slice(guidelineIndex) : '';
  return {
    snippet: snippet ? JSON.parse(`"${snippet}"`) : null,
    guidelines: extractQuotedStrings(guidelineBlock),
  };
}

/**
 * Rebuild the default prompt from pi's source instead of a session snapshot,
 * so the extract reflects the repository rather than one installed run.
 * Runtime-injected sections (project context, skills, cwd, MCP servers) are
 * intentionally absent because they depend on the live workspace.
 */
function buildPiSourcePrompt(repoRoot) {
  const sourceFile = join(repoRoot, 'packages/coding-agent/src/core/system-prompt.ts');
  const packageFile = join(repoRoot, 'packages/coding-agent/package.json');
  if (!existsSync(sourceFile) || !existsSync(packageFile)) return null;

  const source = readFileSync(sourceFile, 'utf8');
  const version = JSON.parse(readFileSync(packageFile, 'utf8')).version;
  const preamble = /promptSections\.preamble\s*=\s*"((?:[^"\\]|\\.)*)";/.exec(source)?.[1];
  const docsTemplate = /promptSections\.docs\s*=\s*`([\s\S]*?)`;/.exec(source)?.[1];
  if (!preamble || !docsTemplate) return null;

  const packageDir = join(repoRoot, 'packages/coding-agent');
  const docs = docsTemplate
    .replace(/\$\{getReadmePath\(\)\}/g, join(packageDir, 'README.md'))
    .replace(/\$\{getDocsPath\(\)\}/g, join(packageDir, 'docs'))
    .replace(/\$\{getExamplesPath\(\)\}/g, join(packageDir, 'examples'));

  const contributions = PI_DEFAULT_TOOLS
    .map((tool) => [tool, readToolContribution(repoRoot, tool)])
    .filter(([, contribution]) => contribution?.snippet);
  const tools = [
    ...contributions.map(([tool, contribution]) => `- ${tool}: ${contribution.snippet}`),
    '',
    'Additional tools may be available.',
  ].join('\n');

  const rules = [];
  const seenRules = new Set();
  const addRule = (rule) => {
    const normalized = rule.trim();
    if (!normalized || seenRules.has(normalized)) return;
    seenRules.add(normalized);
    rules.push(`- ${normalized}`);
  };
  addRule('Use bash for file operations like ls, rg, find');
  for (const [, contribution] of contributions) {
    for (const rule of contribution.guidelines) addRule(rule);
  }
  addRule('Be concise in your responses');
  addRule('Show file paths clearly when working with files');

  const text = [
    preamble,
    `<tools>\n${tools}\n</tools>`,
    `<rules>\n${rules.join('\n')}\n</rules>`,
    `<docs>\n${docs}\n</docs>`,
  ].join('\n\n');

  const rendered = [
    `# pi · 源码默认提示 · CLI/TUI · 任意模型 · ${version}`,
    '',
    '<!--',
    'agent: pi',
    `source: ${sourceFile}`,
    `version: ${version}`,
    'runtime-sections-omitted: project_context, skills, cwd, mcp_servers',
    '-->',
    '',
    text,
    '',
  ].join('\n');

  return { version, text, rendered, sourceFile };
}

function repoCommit(repoRoot) {
  try {
    return execFileSync('git', ['-C', repoRoot, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

/**
 * Codex stores per-model base instructions in its model catalog. Dedupe the
 * templates so shared prompts (for example gpt-5.6-*) are emitted once, with
 * every model slug that uses them recorded in the title.
 */
function buildCodexSourcePrompts(repoRoot) {
  const modelsFile = join(repoRoot, 'codex-rs/models-manager/models.json');
  const fallbackFile = join(repoRoot, 'codex-rs/models-manager/prompt.md');
  if (!existsSync(modelsFile)) return null;

  const version = repoCommit(repoRoot);
  const catalog = JSON.parse(readFileSync(modelsFile, 'utf8')).models ?? [];
  const byHash = new Map();

  const add = (text, model, sourceFile, category) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const hash = hashText(trimmed);
    const existing = byHash.get(hash);
    if (existing) {
      if (model && !existing.models.includes(model)) existing.models.push(model);
      return;
    }
    byHash.set(hash, {
      hash,
      text: trimmed,
      models: model ? [model] : [],
      sourceFile,
      category,
    });
  };

  if (existsSync(fallbackFile)) {
    add(readFileSync(fallbackFile, 'utf8'), null, fallbackFile, 'source');
  }
  for (const model of catalog) {
    const template = model.model_messages?.instructions_template;
    if (typeof template === 'string') add(template, model.slug, modelsFile, 'source-model');
  }

  return { version, entries: [...byHash.values()] };
}

function renderCodexSource(entry, version) {
  const models = entry.models.length ? entry.models.join('/') : '任意模型';
  const placeholders = [...new Set([...entry.text.matchAll(/\{\{[^}\n]+\}\}/g)].map((match) => match[0]))];
  const header = [
    'agent: codex',
    `category: ${entry.category}`,
    'platform: CLI/Desktop',
    `models: ${entry.models.join(', ') || 'unknown'}`,
    `version: ${version}`,
    `source: ${entry.sourceFile}`,
    ...(placeholders.length ? [`placeholders: ${placeholders.join(', ')}`] : []),
    'runtime-appended-separately: environment_context, user_instructions, developer_instructions',
  ];
  return `# Codex · ${CATEGORY_LABELS[entry.category] ?? entry.category} · CLI/Desktop · ${models} · ${version}\n\n<!--\n${header.join('\n')}\n-->\n\n${entry.text}\n`;
}

const GROK_DEFAULT_CONTEXT = {
  system_prompt_label: 'Grok',
  is_non_interactive: false,
  system_reminders_enabled: true,
  memory_enabled: false,
  memory_v2_enabled: false,
  include_browser_verification: false,
  tools: {
    by_kind: {
      read: 'read_file',
      edit: 'search_replace',
      execute: 'run_terminal_command',
      search: 'grep',
      list: 'list_dir',
      plan: 'todo_write',
      task: 'spawn_subagent',
      monitor: 'monitor',
    },
  },
  os_name: 'linux',
  shell_path: '/bin/bash',
  scratch_dir: '/tmp/',
  memory_global_path: '',
  memory_workspace_path: '',
  role_instructions: '',
  persona_instructions: '',
};

function resolveTemplateValue(context, path) {
  return path
    .split('.')
    .reduce((value, key) => (value && typeof value === 'object' ? value[key] : undefined), context);
}

function evaluateTemplateExpression(expression, context) {
  const expr = expression.trim();
  const orParts = expr.split(' or ');
  if (orParts.length > 1) return orParts.some((part) => evaluateTemplateExpression(part, context));
  const andParts = expr.split(' and ');
  if (andParts.length > 1) return andParts.every((part) => evaluateTemplateExpression(part, context));
  if (expr.startsWith('not ')) return !evaluateTemplateExpression(expr.slice(4), context);
  if (expr.endsWith(' is defined')) {
    return resolveTemplateValue(context, expr.slice(0, -' is defined'.length).trim()) !== undefined;
  }
  const equality = /^(.+?)\s*==\s*"([^"]*)"$/.exec(expr);
  if (equality) return resolveTemplateValue(context, equality[1].trim()) === equality[2];
  return Boolean(resolveTemplateValue(context, expr));
}

/** Minimal MiniJinja subset used by grok-build's `${{ var }}` / `${%- if %}` templates. */
function renderGrokTemplate(template, context) {
  const tokens = template.split(/(\$\{\{[\s\S]*?\}\}|\$\{%-?[\s\S]*?%\})/);
  const stack = [];
  let output = '';
  const isActive = () => (stack.length ? stack[stack.length - 1].active : true);

  for (const token of tokens) {
    if (!token) continue;
    if (token.startsWith('${{')) {
      if (!isActive()) continue;
      const value = resolveTemplateValue(context, token.slice(3, -2).trim());
      output += value === undefined || value === null ? '' : String(value);
      continue;
    }
    if (!token.startsWith('${%')) {
      if (isActive()) output += token;
      continue;
    }

    const body = token.replace(/^\$\{%-?/, '').replace(/%\}$/, '').trim();
    output = output.replace(/\s+$/, '');
    if (body.startsWith('if ')) {
      const parentActive = isActive();
      const value = parentActive ? evaluateTemplateExpression(body.slice(3), context) : false;
      stack.push({ parentActive, active: parentActive && value, taken: parentActive && value });
    } else if (body.startsWith('elif ')) {
      const frame = stack[stack.length - 1];
      const value = frame.parentActive && !frame.taken
        ? evaluateTemplateExpression(body.slice(5), context)
        : false;
      frame.active = frame.parentActive && !frame.taken && value;
      frame.taken = frame.taken || (frame.parentActive && value);
    } else if (body === 'else') {
      const frame = stack[stack.length - 1];
      frame.active = frame.parentActive && !frame.taken;
      frame.taken = true;
    } else if (body === 'endif') {
      stack.pop();
    }
  }

  return output.trim();
}

function buildGrokSourcePrompts(repoRoot) {
  const templateDir = join(repoRoot, 'crates/codegen/xai-grok-agent/templates');
  const promptFile = join(templateDir, 'prompt.md');
  const subagentFile = join(templateDir, 'subagent_prompt.md');
  if (!existsSync(promptFile)) return null;

  const revFile = join(repoRoot, 'SOURCE_REV');
  const upstreamRev = existsSync(revFile) ? readFileSync(revFile, 'utf8').trim() : repoCommit(repoRoot);
  const version = upstreamRev.slice(0, 9);
  const context = {
    ...GROK_DEFAULT_CONTEXT,
    working_directory: repoRoot,
    current_date: new Date().toISOString().slice(0, 10),
  };

  const entries = [{
    category: 'source',
    text: renderGrokTemplate(readFileSync(promptFile, 'utf8'), context),
    fileName: 'source-prompt.md',
    sourceFile: promptFile,
  }];
  if (existsSync(subagentFile)) {
    entries.push({
      category: 'source-subagent',
      text: renderGrokTemplate(readFileSync(subagentFile, 'utf8'), context),
      fileName: 'source-subagent.md',
      sourceFile: subagentFile,
    });
  }
  return { version, upstreamRev, entries };
}

function renderGrokSource(entry, version, upstreamRev) {
  const header = [
    'agent: grok-build',
    `category: ${entry.category}`,
    'platform: CLI/TUI',
    'models: Grok',
    `version: ${version}`,
    upstreamRev === version ? null : `upstream-rev: ${upstreamRev}`,
    `source: ${entry.sourceFile}`,
    'render-context: interactive CLI, default grok-build toolset, memory disabled',
    'runtime-appended-separately: AGENTS.md, skills, user_query, environment details',
  ].filter(Boolean);
  return `# Grok Build · ${CATEGORY_LABELS[entry.category] ?? entry.category} · CLI/TUI · Grok · ${version}\n\n<!--\n${header.join('\n')}\n-->\n\n${entry.text}\n`;
}

function formatValues(values, limit = 4) {
  const sorted = [...values].sort();
  if (sorted.length <= limit) return sorted.join(', ');
  return `${sorted.slice(0, limit).join(', ')} 等 ${sorted.length} 个`;
}

function renderVariant(variant) {
  const meta = variant.meta;
  const title = [
    AGENT_TITLES[variant.agent] ?? variant.agent,
    [...meta.categories].sort().map((category) => CATEGORY_LABELS[category] ?? category).join('/'),
    [...meta.platforms].sort().join('/'),
    formatValues(meta.models),
    formatValues(meta.versions),
  ].filter(Boolean).join(' · ');

  const header = [
    `agent: ${variant.agent}`,
    `hash: ${variant.hash}`,
    `category: ${[...meta.categories].sort().join(', ') || 'unknown'}`,
    `platform: ${[...meta.platforms].sort().join(', ') || 'unknown'}`,
    `models: ${[...meta.models].sort().join(', ') || 'unknown'}`,
    `versions: ${[...meta.versions].sort().join(', ') || 'unknown'}`,
    `occurrences: ${meta.occurrences}`,
    `first-seen: ${meta.firstSeen ?? 'unknown'}`,
    `last-seen: ${meta.lastSeen ?? 'unknown'}`,
    meta.sectionNames ? `sections: ${meta.sectionNames.join(', ')}` : null,
  ].filter(Boolean);
  return `# ${title}\n\n<!--\n${header.join('\n')}\n-->\n\n${variant.text}\n`;
}

function pickLatest(variants) {
  const sorted = [...variants].sort((a, b) => (b.meta.lastSeen ?? '').localeCompare(a.meta.lastSeen ?? ''));
  return sorted.find((variant) => variant.meta.categories.has('main')) ?? sorted[0] ?? null;
}

const { values } = parseArgs({
  options: {
    agent: { type: 'string', multiple: true },
    out: { type: 'string' },
  },
});

const selectedAgents = values.agent?.length ? values.agent : Object.keys(AGENTS);
for (const name of selectedAgents) {
  if (!AGENTS[name]) {
    console.error(`unknown agent: ${name} (expected: ${Object.keys(AGENTS).join(', ')})`);
    process.exit(1);
  }
}

const outDir = resolve(values.out ?? join(repoRoot, 'tmp/agent-system-prompts'));
mkdirSync(outDir, { recursive: true });

const index = [];
const summary = [];

for (const name of selectedAgents) {
  const { root } = AGENTS[name];
  const files = walkJsonl(root);
  const variants = new Map();
  for (const file of files) {
    if (name === 'pi') extractPi(file, variants);
    else if (name === 'claude-code') extractClaudeCode(file, variants);
    else extractCodex(file, variants);
  }

  const agentDir = join(outDir, name);
  mkdirSync(agentDir, { recursive: true });

  for (const variant of variants.values()) {
    writeFileSync(join(agentDir, `${variant.hash}.md`), renderVariant(variant), 'utf8');
    index.push({
      agent: name,
      hash: variant.hash,
      file: relative(outDir, join(agentDir, `${variant.hash}.md`)),
      chars: variant.text.length,
      occurrences: variant.meta.occurrences,
      firstSeen: variant.meta.firstSeen,
      lastSeen: variant.meta.lastSeen,
      versions: [...variant.meta.versions].sort(),
      models: [...variant.meta.models].sort(),
      platforms: [...variant.meta.platforms].sort(),
      categories: [...variant.meta.categories].sort(),
      ...(variant.meta.sectionNames ? { sections: variant.meta.sectionNames } : {}),
      sessionFiles: [...variant.meta.sessionFiles].map((file) => relative(root, file)),
    });
  }

  const sourceArtifacts = [];

  if (name === 'pi') {
    const piSource = buildPiSourcePrompt(PI_SOURCE_ROOT);
    if (piSource) {
      writeFileSync(join(agentDir, 'source-system-prompt.ts'), readFileSync(piSource.sourceFile, 'utf8'), 'utf8');
      sourceArtifacts.push({
        fileName: `source-${piSource.version}.md`,
        hash: hashText(piSource.text),
        text: piSource.text,
        rendered: piSource.rendered,
        models: [],
        versions: [piSource.version],
        platforms: ['CLI/TUI'],
        categories: ['source'],
        sourceFile: piSource.sourceFile,
      });
    } else {
      console.error(`pi source not found at ${PI_SOURCE_ROOT}; falling back to session snapshots`);
    }
  }

  if (name === 'codex') {
    const codexSource = buildCodexSourcePrompts(CODEX_SOURCE_ROOT);
    if (codexSource) {
      for (const entry of codexSource.entries) {
        sourceArtifacts.push({
          fileName: entry.models.length ? `source-${entry.models[0]}.md` : 'source-default.md',
          hash: entry.hash,
          text: entry.text,
          rendered: renderCodexSource(entry, codexSource.version),
          models: entry.models,
          versions: [codexSource.version],
          platforms: ['CLI/Desktop'],
          categories: [entry.category],
          sourceFile: entry.sourceFile,
        });
      }
    } else {
      console.error(`codex source not found at ${CODEX_SOURCE_ROOT}; falling back to session snapshots`);
    }
  }

  if (name === 'grok-build') {
    const grokSource = buildGrokSourcePrompts(GROK_SOURCE_ROOT);
    if (grokSource) {
      for (const entry of grokSource.entries) {
        sourceArtifacts.push({
          fileName: entry.fileName,
          hash: hashText(entry.text),
          text: entry.text,
          rendered: renderGrokSource(entry, grokSource.version, grokSource.upstreamRev),
          models: ['Grok'],
          versions: [grokSource.version],
          platforms: ['CLI/TUI'],
          categories: [entry.category],
          sourceFile: entry.sourceFile,
        });
      }
    } else {
      console.error(`grok-build source not found at ${GROK_SOURCE_ROOT}; no grok prompts written`);
    }
  }

  for (const artifact of sourceArtifacts) {
    writeFileSync(join(agentDir, artifact.fileName), artifact.rendered, 'utf8');
    index.push({
      agent: name,
      hash: artifact.hash,
      file: relative(outDir, join(agentDir, artifact.fileName)),
      chars: artifact.text.length,
      occurrences: Math.max(artifact.models.length, 1),
      firstSeen: null,
      lastSeen: null,
      versions: artifact.versions,
      models: artifact.models,
      platforms: artifact.platforms,
      categories: artifact.categories,
      sourceFile: artifact.sourceFile,
      sessionFiles: [],
    });
  }

  const latest = pickLatest(variants.values());
  const preferredSource = name === 'codex'
    ? (sourceArtifacts.find((artifact) => artifact.categories.includes('source-model')) ?? sourceArtifacts[0])
    : sourceArtifacts[0];
  if (preferredSource) {
    writeFileSync(join(outDir, `${name}.latest.md`), preferredSource.rendered, 'utf8');
  } else if (latest) {
    writeFileSync(join(outDir, `${name}.latest.md`), renderVariant(latest), 'utf8');
  }

  summary.push({
    agent: name,
    sessions: files.length,
    variants: variants.size + sourceArtifacts.length,
    latest: preferredSource ? preferredSource.fileName.replace(/\.md$/, '') : (latest?.hash ?? null),
    latestChars: preferredSource ? preferredSource.text.length : (latest?.text.length ?? 0),
  });
}

index.sort((a, b) => (a.agent === b.agent ? (b.lastSeen ?? '').localeCompare(a.lastSeen ?? '') : a.agent.localeCompare(b.agent)));
writeFileSync(join(outDir, 'index.json'), `${JSON.stringify(index, null, 2)}\n`, 'utf8');

const width = Math.max(...summary.map((row) => row.agent.length));
for (const row of summary) {
  console.log(
    `${row.agent.padEnd(width)}  sessions=${String(row.sessions).padStart(3)}  variants=${String(row.variants).padStart(3)}  latest=${row.latest ?? '-'} (${row.latestChars} chars)`,
  );
}
console.log(`\nwritten to ${outDir}`);
