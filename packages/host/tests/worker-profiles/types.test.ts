import { describe, it, expect } from 'vitest';
import { PRESET_AGENT_PROFILES } from '../../src/worker-profiles/types.js';
import {
  PROJECT_COORDINATOR_ALLOWED_TOOLS,
  PROJECT_COORDINATOR_PROFILE_ID,
} from '../../src/project/identity.js';
import { isToolVisible, resolveAllowedTools } from '@duya/agent-runtime/authorization/tool-filter';
import { sessionTool } from '../../src/worker-tool-bindings/session.js';

describe('PRESET_AGENT_PROFILES', () => {
  it('project-coordinator runs on the dedicated project prompt system', () => {
    const coordinator = PRESET_AGENT_PROFILES.find((p) => p.id === PROJECT_COORDINATOR_PROFILE_ID)!;
    expect(coordinator.allowedTools).toEqual(['session', 'project']);
    expect(PROJECT_COORDINATOR_ALLOWED_TOOLS).toEqual(['session', 'project']);
    expect(PROJECT_COORDINATOR_ALLOWED_TOOLS).not.toContain('todo');
    expect(coordinator.promptSystem).toBe('project');
    expect(coordinator.suppressIdentityBlock).toBe(true);
    expect(coordinator.identityPrompt).toBeUndefined();
    expect(coordinator.userVisible).toBe(false);
    const result = resolveAllowedTools(
      coordinator,
      ['session', 'session_spawn', 'project', 'todo', 'read', 'write', 'bash', 'task', 'memory', 'tool_catalog', 'tool_invoke'],
    );
    expect(result.allowed.sort()).toEqual(['project', 'session']);
    expect(result.denied).toEqual(expect.arrayContaining(['session_spawn', 'todo', 'tool_catalog', 'tool_invoke']));
    expect(result.isValid).toBe(true);
  });

  it('registers the canonical session capability needed by Project Coordinator', () => {
    const definition = sessionTool.toTool();
    expect(definition.name).toBe('session');
    expect(definition.input_schema).toHaveProperty('properties.projectTask');
    expect(isToolVisible(definition.name, 'deferred', new Set(), {
      profileAllowedPatterns: PROJECT_COORDINATOR_ALLOWED_TOOLS,
    })).toBe(true);
  });
  it('includes the memory-curator preset', () => {
    const curator = PRESET_AGENT_PROFILES.find((p) => p.id === 'memory-curator');
    expect(curator).toBeDefined();
    expect(curator!.isPreset).toBe(true);
    expect(curator!.userVisible).toBe(false);
    expect(curator!.isEnabled).toBe(true);
    expect(curator!.allowedTools).toEqual(['read', 'write', 'edit', 'grep', 'glob']);
  });

  it('memory-curator denies shell, subagent, vision, and self-management tools', () => {
    const curator = PRESET_AGENT_PROFILES.find((p) => p.id === 'memory-curator')!;
    expect(curator.disallowedTools).toContain('bash');
    expect(curator.disallowedTools).toContain('powershell');
    expect(curator.disallowedTools).toContain('task');
    expect(curator.disallowedTools).toContain('vision_analyze');
    expect(curator.disallowedTools).toContain('duya_cli');
    expect(curator.disallowedTools).toContain('tool_catalog');
    expect(curator.disallowedTools).toContain('skill');
  });

  it('memory-curator disables volatile prompt sections', () => {
    const curator = PRESET_AGENT_PROFILES.find((p) => p.id === 'memory-curator')!;
    const disabled = curator.promptProfile?.disableSections ?? [];
    expect(disabled).toContain('memory');
    expect(disabled).toContain('memoryContent');
    expect(disabled).toContain('skills');
    expect(disabled).toContain('agentsMd');
    expect(disabled).toContain('rules');
  });

  it('general-purpose cuts volatile sections via denylist, not a whitelist (plan 557 phase 2)', () => {
    // The desktop General sessions run on this preset. The old
    // enableSections whitelist silently dropped the skills catalog for its
    // entire lifetime (plan 535 A-6); the preset now uses a denylist so new
    // sections default to visible.
    const general = PRESET_AGENT_PROFILES.find((p) => p.id === 'general-purpose')!;
    const disabled = general.promptProfile?.disableSections ?? [];
    expect(disabled).toEqual(expect.arrayContaining([
      'configProtection', 'outputStyle', 'mcp', 'scratchpad',
      'sessionSearch', 'sessionGuidance',
      'visionGuidelines', 'visualVerification',
    ]));
    // Whitelist removed — it must never come back for main presets.
    expect(general.promptProfile?.enableSections).toBeUndefined();
  });

  it('resolveAllowedTools whitelists exactly the 5 file tools for memory-curator', () => {
    const curator = PRESET_AGENT_PROFILES.find((p) => p.id === 'memory-curator')!;
    const allTools = [
      'read', 'write', 'edit', 'grep', 'glob',
      'bash', 'powershell', 'task', 'browser',
      'show_widget', 'AskUserQuestion', 'duya_cli', 'tool_catalog',
      'skill', 'todo', 'vision_analyze',
    ];
    const result = resolveAllowedTools(curator, allTools);
    expect(result.allowed.sort()).toEqual(['edit', 'glob', 'grep', 'read', 'write']);
    expect(result.denied).toContain('bash');
    expect(result.denied).toContain('task');
    expect(result.isValid).toBe(true);
  });

  it('memory-curator is distinct from the explore preset (different toolset)', () => {
    const curator = PRESET_AGENT_PROFILES.find((p) => p.id === 'memory-curator')!;
    const explore = PRESET_AGENT_PROFILES.find((p) => p.id === 'explore')!;
    expect(curator.allowedTools).not.toEqual(explore.allowedTools);
    expect(curator.allowedTools).toContain('write');
    expect(explore.disallowedTools).toContain('write');
  });

  it('gateway profile keeps full tooling (write/edit/todo/duya_cli/vision)', () => {
    const gateway = PRESET_AGENT_PROFILES.find((p) => p.id === 'gateway');
    expect(gateway).toBeDefined();
    expect(gateway!.promptSystem).toBe('gateway');
    const allTools = [
      'read', 'write', 'edit', 'grep', 'glob', 'bash', 'powershell',
      'todo', 'duya_cli', 'vision_analyze', 'send_artifact', 'skill',
    ];
    const result = resolveAllowedTools(gateway!, allTools);
    for (const t of allTools) {
      expect(result.allowed).toContain(t);
    }
  });

  it('gateway profile still denies desktop-only, recursive, and mode-switching tools', () => {
    const gateway = PRESET_AGENT_PROFILES.find((p) => p.id === 'gateway')!;
    const allTools = [
      'read', 'write', 'edit', 'todo', 'duya_cli', 'vision_analyze',
      'mcp_duya_app_vision_analyze', 'show_widget', 'AskUserQuestion', 'task', 'memory',
      'read_module', 'EnterPlanMode', 'ExitPlanMode', 'SwitchMode',
    ];
    const result = resolveAllowedTools(gateway, allTools);
    for (const t of ['show_widget', 'AskUserQuestion', 'task', 'memory', 'read_module', 'EnterPlanMode', 'ExitPlanMode', 'SwitchMode']) {
      expect(result.denied).toContain(t);
    }
    expect(result.allowed).toContain('mcp_duya_app_vision_analyze');
  });

  it('gateway profile re-enables memory/sessionGuidance/skills/tasks prompt sections', () => {
    const gateway = PRESET_AGENT_PROFILES.find((p) => p.id === 'gateway')!;
    const disabled = gateway.promptProfile?.disableSections ?? [];
    expect(disabled).not.toContain('memory');
    expect(disabled).not.toContain('sessionGuidance');
    expect(disabled).not.toContain('skills');
    expect(disabled).not.toContain('generalTaskGuidance');
  });

  it('listUserVisible excludes hidden main presets like project-coordinator', async () => {
    const { InMemoryAgentProfileService } = await import('../../src/worker-profiles/AgentProfileService.js');
    const svc = new InMemoryAgentProfileService();
    const visibleIds = svc.listUserVisible().map((p) => p.id);
    expect(visibleIds).toContain('general-purpose');
    expect(visibleIds).toContain('code-expert');
    expect(visibleIds).not.toContain('project-coordinator');
  });
});
