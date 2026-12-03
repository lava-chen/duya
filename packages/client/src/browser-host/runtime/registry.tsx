import React, { type ReactNode } from "react";
import type { EphemeralCallState } from "../../core/index.js";
import type {
  ConversationToolResultEntry,
  PendingInteraction,
  UiWidgetPayload,
} from "@duya/harness/protocol";
import type { StateEntryRecord } from "@duya/protocol";
import type {
  RendererTier,
  UiCodeFenceRendererRegistration,
  UiExtension,
  UiExtensionCommand,
  UiMarkdownRendererRegistration,
  UiMarkdownService,
  UiPanelPageRegistration,
  UiRailActionRegistration,
  UiRenderContext,
  UiRendererRegistration,
  UiShellRegistration,
  UiWorkbenchStageRegistration,
  UiSidebarSectionRegistration,
  UiThemeMode,
  UiThemeOverride,
} from "../extensions/types";
import {
  adaptUiMarkdownRegistration,
  createPlainTextUiMarkdownService,
} from "./markdown-service";

const TIER_RANK: Readonly<Record<RendererTier, number>> = {
  user: 3,
  protocol: 2,
  trait: 1,
  raw: 0,
};

interface RegisteredRenderer {
  readonly reg: UiRendererRegistration;
  readonly tier: RendererTier;
  readonly registrationOrder: number;
}

interface RegisteredService<T> {
  readonly reg: T;
  readonly registrationOrder: number;
}

function inferTier(reg: UiRendererRegistration): RendererTier {
  if (reg.tier) return reg.tier;
  if (reg.protocol) return "protocol";
  if (reg.trait) return "trait";
  return "raw";
}

function matchesProtocolAndTrait(
  reg: UiRendererRegistration,
  protocol: string | null,
  traits: ReadonlyArray<string>,
): boolean {
  if (reg.protocol && reg.protocol !== protocol) return false;
  if (reg.trait && !traits.includes(reg.trait)) return false;
  return true;
}

function compareCandidates(
  a: { item: RegisteredRenderer; specificity: number },
  b: { item: RegisteredRenderer; specificity: number },
): number {
  const tierDiff = TIER_RANK[b.item.tier] - TIER_RANK[a.item.tier];
  if (tierDiff !== 0) return tierDiff;
  const specDiff = b.specificity - a.specificity;
  if (specDiff !== 0) return specDiff;
  const prioDiff = (b.item.reg.priority ?? 0) - (a.item.reg.priority ?? 0);
  if (prioDiff !== 0) return prioDiff;
  return b.item.registrationOrder - a.item.registrationOrder;
}

function compareServices<T extends { priority?: number }>(
  a: RegisteredService<T>,
  b: RegisteredService<T>,
): number {
  const prioDiff = (b.reg.priority ?? 0) - (a.reg.priority ?? 0);
  if (prioDiff !== 0) return prioDiff;
  return b.registrationOrder - a.registrationOrder;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function renderRawEntryFallback(entry: StateEntryRecord): ReactNode {
  return (
    <div
      key={entry.entry_id}
      data-duya-entry={entry.kind}
      className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs text-[var(--text)]"
    >
      <div className="flex items-center gap-2 font-mono text-[var(--muted)]">
        <span className="text-[var(--accent)]">#{entry.entry_seq}</span>
        <span className="font-semibold text-[var(--text)]">{entry.kind}</span>
        <span>{entry.entry_id.slice(0, 10)}</span>
      </div>
      <pre className="mt-1 overflow-x-auto font-mono text-[11px] text-[var(--muted)]">
        {safeJson(entry.data)}
      </pre>
    </div>
  );
}

function renderRawEphemeralFallback(eph: EphemeralCallState): ReactNode {
  return (
    <div
      key={eph.callId}
      data-duya-ephemeral={eph.kind}
      className="rounded-lg border border-[var(--border-weak)] bg-[var(--surface)] px-3 py-2 text-xs text-[var(--muted)]"
    >
      <span className="font-mono text-[var(--warning)]">[ephemeral:{eph.kind}]</span>{" "}
      <span className="font-mono">{eph.callId}</span>
    </div>
  );
}

/**
 * Tiered UI extension & renderer registry (Desktop / Web counterpart to `TuiExtensionRegistry`).
 *
 * Renderers are strictly ordered by `(matchTier, specificity, priority, registrationOrder)`
 * so Trait renderers remain protocol-agnostic and can always be specialized cleanly.
 */
export class UiExtensionRegistry {
  private readonly renderers: RegisteredRenderer[] = [];
  private readonly markdownRenderers: Array<RegisteredService<UiMarkdownRendererRegistration>> = [];
  private readonly codeFenceRenderers: Array<RegisteredService<UiCodeFenceRendererRegistration>> = [];
  private readonly panelPages: Array<RegisteredService<UiPanelPageRegistration>> = [];
  private readonly sidebarSections: Array<RegisteredService<UiSidebarSectionRegistration>> = [];
  private readonly railActions: Array<RegisteredService<UiRailActionRegistration>> = [];
  private readonly shells: Array<RegisteredService<UiShellRegistration>> = [];
  private readonly stages: Array<RegisteredService<UiWorkbenchStageRegistration>> = [];
  private readonly themeOverrides: UiThemeOverride[] = [];
  private readonly protocolTraits = new Map<string, string[]>();
  private readonly commands: UiExtensionCommand[] = [];
  private seq = 0;

  registerExtension(ext: UiExtension): void {
    if (ext.theme) {
      this.themeOverrides.push(ext.theme);
    }
    ext.register({
      registerRenderer: (reg) => this.registerRenderer(reg),
      registerTheme: (override) => this.themeOverrides.push(override),
      registerProtocolTraits: (protocol, traits) => {
        const prev = this.protocolTraits.get(protocol) ?? [];
        this.protocolTraits.set(protocol, [...new Set([...prev, ...traits])]);
      },
      registerCommand: (cmd) => this.commands.push(cmd),
      registerMarkdownRenderer: (reg) => this.registerMarkdownRenderer(reg),
      registerCodeFenceRenderer: (reg) => this.registerCodeFenceRenderer(reg),
      registerPanelPage: (reg) => this.registerPanelPage(reg),
      registerSidebarSection: (reg) => this.registerSidebarSection(reg),
      registerRailAction: (reg) => this.registerRailAction(reg),
      registerShell: (reg) => this.registerShell(reg),
      registerWorkbenchStage: (reg) => this.registerWorkbenchStage(reg),
    });
  }

  registerExtensions(extensions: ReadonlyArray<UiExtension>): void {
    const sorted = [...extensions].sort((a, b) => {
      const orderDiff = (a.order ?? 100) - (b.order ?? 100);
      return orderDiff !== 0 ? orderDiff : a.name.localeCompare(b.name);
    });
    for (const ext of sorted) {
      this.registerExtension(ext);
    }
  }

  registerRenderer(reg: UiRendererRegistration): void {
    this.renderers.push({
      reg,
      tier: inferTier(reg),
      registrationOrder: ++this.seq,
    });
  }

  registerMarkdownRenderer(reg: UiMarkdownRendererRegistration): void {
    this.markdownRenderers.push({ reg, registrationOrder: ++this.seq });
  }

  registerCodeFenceRenderer(reg: UiCodeFenceRendererRegistration): void {
    this.codeFenceRenderers.push({ reg, registrationOrder: ++this.seq });
  }

  registerPanelPage(reg: UiPanelPageRegistration): void {
    this.panelPages.push({ reg, registrationOrder: ++this.seq });
  }

  registerSidebarSection(reg: UiSidebarSectionRegistration): void {
    this.sidebarSections.push({ reg, registrationOrder: ++this.seq });
  }

  registerRailAction(reg: UiRailActionRegistration): void {
    this.railActions.push({ reg, registrationOrder: ++this.seq });
  }

  registerShell(reg: UiShellRegistration): void {
    this.shells.push({ reg, registrationOrder: ++this.seq });
  }

  registerWorkbenchStage(reg: UiWorkbenchStageRegistration): void {
    this.stages.push({ reg, registrationOrder: ++this.seq });
  }

  resolveWorkbenchStage(): UiWorkbenchStageRegistration | null {
    return [...this.stages].sort(compareServices)[0]?.reg ?? null;
  }

  getCommands(): readonly UiExtensionCommand[] {
    return this.commands;
  }

  getPanelPages(): readonly UiPanelPageRegistration[] {
    const byId = new Map<string, UiPanelPageRegistration>();
    for (const item of [...this.panelPages].sort(compareServices).reverse()) {
      byId.set(item.reg.id, item.reg);
    }
    return [...byId.values()];
  }

  resolvePanelPage(pageId: string): UiPanelPageRegistration | null {
    const matching = this.panelPages
      .filter((item) => item.reg.id === pageId)
      .sort(compareServices);
    return matching[0]?.reg ?? null;
  }

  getSidebarSections(): readonly UiSidebarSectionRegistration[] {
    return [...this.sidebarSections]
      .sort((a, b) => {
        const orderDiff = (a.reg.order ?? 100) - (b.reg.order ?? 100);
        if (orderDiff !== 0) return orderDiff;
        const prioDiff = (b.reg.priority ?? 0) - (a.reg.priority ?? 0);
        if (prioDiff !== 0) return prioDiff;
        return a.registrationOrder - b.registrationOrder;
      })
      .map((item) => item.reg);
  }

  getRailActions(): readonly UiRailActionRegistration[] {
    return [...this.railActions]
      .sort((a, b) => {
        const orderDiff = (a.reg.order ?? 100) - (b.reg.order ?? 100);
        return orderDiff !== 0 ? orderDiff : a.registrationOrder - b.registrationOrder;
      })
      .map((item) => item.reg);
  }

  getThemeCssVariables(mode: UiThemeMode): Record<string, string> {
    const vars: Record<string, string> = {};
    for (const entry of this.themeOverrides) {
      if (entry.common) Object.assign(vars, entry.common);
      const modeMap = mode === "light" ? entry.light : entry.dark;
      if (modeMap) Object.assign(vars, modeMap);
    }
    return vars;
  }

  resolveCodeFence(lang: string, code: string): ReactNode | null {
    const candidates = this.codeFenceRenderers
      .filter((item) => !item.reg.languages || item.reg.languages.includes(lang))
      .sort(compareServices);
    for (const item of candidates) {
      const node = item.reg.render(lang, code);
      if (node !== null && node !== undefined) return node;
    }
    return null;
  }

  resolveMarkdownService(bindingId?: string): UiMarkdownService {
    let selected: UiMarkdownRendererRegistration | undefined;
    if (bindingId) {
      selected = this.markdownRenderers
        .filter((item) => item.reg.id === bindingId)
        .sort(compareServices)[0]?.reg;
    }
    if (!selected && this.markdownRenderers.length > 0) {
      selected = [...this.markdownRenderers].sort(compareServices)[0]?.reg;
    }
    if (!selected) {
      return createPlainTextUiMarkdownService();
    }
    return adaptUiMarkdownRegistration(selected, (lang, code) =>
      this.resolveCodeFence(lang, code),
    );
  }

  resolveShell(shellId?: string): UiShellRegistration | null {
    if (shellId) {
      const matching = this.shells
        .filter((item) => item.reg.id === shellId)
        .sort(compareServices);
      if (matching[0]) return matching[0].reg;
    }
    return [...this.shells].sort(compareServices)[0]?.reg ?? null;
  }

  resolveTraits(
    protocol: string | null,
    traits: ReadonlyArray<string>,
  ): ReadonlyArray<string> {
    if (traits.length > 0 || !protocol) return traits;
    return this.protocolTraits.get(protocol) ?? traits;
  }

  createContext(
    base: Omit<UiRenderContext, "renderToolCall" | "renderToolResult">,
  ): UiRenderContext {
    const resolvedTraits = this.resolveTraits(base.protocol, base.traits);
    const ctx: UiRenderContext = {
      ...base,
      traits: resolvedTraits,
      renderToolCall: (name, input, toolCallId) =>
        this.resolveToolCallNode(name, input, ctx, toolCallId),
      renderToolResult: (entry) => this.resolveToolResultNode(entry, ctx),
    };
    return ctx;
  }

  private selectCandidates(
    protocol: string | null,
    traits: ReadonlyArray<string>,
    filter: (item: RegisteredRenderer) => number | null,
  ): RegisteredRenderer[] {
    const matched: Array<{ item: RegisteredRenderer; specificity: number }> = [];
    for (const item of this.renderers) {
      if (!matchesProtocolAndTrait(item.reg, protocol, traits)) continue;
      const spec = filter(item);
      if (spec === null) continue;
      const baseSpec =
        (item.reg.protocol ? 1 : 0) + (item.reg.trait ? 1 : 0);
      matched.push({ item, specificity: baseSpec + spec });
    }
    matched.sort(compareCandidates);
    return matched.map((m) => m.item);
  }

  resolveEntryNode(entry: StateEntryRecord, ctx: UiRenderContext): ReactNode {
    if (!ctx.rawMode) {
      const candidates = this.selectCandidates(ctx.protocol, ctx.traits, (item) => {
        if (!item.reg.renderEntry) return null;
        if (item.reg.entryKind && item.reg.entryKind !== entry.kind) return null;
        return item.reg.entryKind ? 1 : 0;
      });
      for (const item of candidates) {
        const out = item.reg.renderEntry?.(entry, ctx);
        if (out !== null && out !== undefined) return out;
      }
    }
    return renderRawEntryFallback(entry);
  }

  resolveToolCallNode(
    name: string,
    input: Record<string, unknown>,
    ctx: UiRenderContext,
    toolCallId?: string,
  ): ReactNode {
    const candidates = this.selectCandidates(ctx.protocol, ctx.traits, (item) => {
      if (!item.reg.renderToolCall) return null;
      if (item.reg.toolName && item.reg.toolName !== name) return null;
      return item.reg.toolName ? 1 : 0;
    });
    for (const item of candidates) {
      const out = item.reg.renderToolCall?.(name, input, ctx, toolCallId);
      if (out !== null && out !== undefined) return out;
    }
    return (
      <div
        key={toolCallId ?? `tc:${name}`}
        data-duya-tool-call={name}
        className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs"
      >
        <div className="font-mono font-medium text-[var(--accent)]">{name}</div>
        <pre className="mt-1 overflow-x-auto font-mono text-[11px] text-[var(--muted)]">
          {safeJson(input)}
        </pre>
      </div>
    );
  }

  resolveToolResultNode(
    entry: ConversationToolResultEntry,
    ctx: UiRenderContext,
  ): ReactNode {
    const candidates = this.selectCandidates(ctx.protocol, ctx.traits, (item) => {
      if (!item.reg.renderToolResult) return null;
      if (item.reg.toolName && item.reg.toolName !== entry.toolName) return null;
      return item.reg.toolName ? 1 : 0;
    });
    for (const item of candidates) {
      const out = item.reg.renderToolResult?.(entry, ctx);
      if (out !== null && out !== undefined) return out;
    }
    return (
      <div
        key={`tr:${entry.toolCallId}`}
        data-duya-tool-result={entry.toolName}
        className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs"
      >
        <div className="flex items-center gap-2 font-mono">
          <span className={entry.ok ? "text-[var(--success)]" : "text-[var(--error)]"}>
            {entry.ok ? "✓" : "✗"}
          </span>
          <span className="font-medium text-[var(--text)]">{entry.toolName}</span>
        </div>
        <pre className="mt-1 overflow-x-auto font-mono text-[11px] text-[var(--muted)]">
          {entry.ok ? safeJson(entry.output) : (entry.error ?? "failed")}
        </pre>
      </div>
    );
  }

  resolveEphemeralNode(eph: EphemeralCallState, ctx: UiRenderContext): ReactNode {
    if (!ctx.rawMode) {
      const candidates = this.selectCandidates(ctx.protocol, ctx.traits, (item) =>
        item.reg.renderEphemeral ? 0 : null,
      );
      for (const item of candidates) {
        const out = item.reg.renderEphemeral?.(eph, ctx);
        if (out !== null && out !== undefined) return out;
      }
    }
    return renderRawEphemeralFallback(eph);
  }

  resolveWidgetNode(
    key: string,
    payload: UiWidgetPayload,
    ctx: UiRenderContext,
  ): ReactNode {
    const candidates = this.selectCandidates(ctx.protocol, ctx.traits, (item) => {
      if (!item.reg.renderWidget) return null;
      if (item.reg.widgetKey && item.reg.widgetKey !== key) return null;
      return item.reg.widgetKey ? 1 : 0;
    });
    for (const item of candidates) {
      const out = item.reg.renderWidget?.(key, payload, ctx);
      if (out !== null && out !== undefined) return out;
    }
    return null;
  }

  resolveInteractionNode(
    req: PendingInteraction,
    ctx: UiRenderContext,
  ): ReactNode {
    const candidates = this.selectCandidates(ctx.protocol, ctx.traits, (item) => {
      if (!item.reg.renderInteraction) return null;
      if (item.reg.uiKind && item.reg.uiKind !== req.uiKind) return null;
      return item.reg.uiKind ? 1 : 0;
    });
    for (const item of candidates) {
      const out = item.reg.renderInteraction?.(req, ctx);
      if (out !== null && out !== undefined) return out;
    }
    return (
      <div
        key={`interaction:${req.id}`}
        data-duya-interaction={req.uiKind}
        className="rounded-lg border border-[var(--warning)] bg-[var(--warning-soft)] p-3 text-xs text-[var(--text)]"
      >
        <div className="font-mono font-semibold text-[var(--warning)]">{req.uiKind}</div>
        <pre className="mt-1 overflow-x-auto font-mono text-[11px] text-[var(--muted)]">
          {safeJson(req.payload)}
        </pre>
      </div>
    );
  }
}

export function applyUiThemeVariables(
  element: HTMLElement | null,
  vars: Readonly<Record<string, string>>,
): () => void {
  if (!element) return () => {};
  const previous = new Map<string, string>();
  for (const [key, value] of Object.entries(vars)) {
    previous.set(key, element.style.getPropertyValue(key));
    element.style.setProperty(key, value);
  }
  return () => {
    for (const [key, prev] of previous.entries()) {
      if (prev) element.style.setProperty(key, prev);
      else element.style.removeProperty(key);
    }
  };
}
