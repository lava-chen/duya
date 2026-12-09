import type { ComposerInputContribution } from "@duya/plugin/session";
import type {
  EphemeralCallState,
  InteractionPresentation,
  WidgetPresentation,
} from "@duya/tui";
import type { JsonValue, StateEntryRecord } from "@duya-ai/protocol";
import type { StyledLine } from "../engine/index.js";
import type { TerminalCapabilities } from "../engine/terminal/capabilities.js";
import type {
  CodeFenceRendererRegistration,
  ImageRendererRegistration,
  LinkHandlerContext,
  LinkHandlerRegistration,
  MarkdownRendererRegistration,
  MarkdownService,
  RendererRegistration,
  RendererTier,
  TuiExtension,
  TuiExtensionCommand,
  TuiKeybindingRegistration,
  TuiProtocolExtension,
  TuiInteractionHandlerRegistration,
  TuiHostAuthorizedInteractionRegistration,
  TuiRenderContext,
  TuiSessionCapabilityRegistration,
  TuiShellRegistration,
} from "../extensions/types.js";
import type { LinkTarget } from "../links/target.js";
import type { DocumentBlock } from "../rendering/document.js";
import { legacyLines } from "../rendering/legacy-lines.js";
import { ANSI, compactJson, paint, type AnsiPalette } from "../theme.js";
import {
  adaptMarkdownRegistration,
  createPlainTextMarkdownService,
} from "./markdown-fallback.js";

const TIER_RANK: Readonly<Record<RendererTier, number>> = {
  user: 3,
  protocol: 2,
  trait: 1,
  raw: 0,
};

interface RegisteredRenderer {
  readonly reg: RendererRegistration;
  readonly tier: RendererTier;
  readonly registrationOrder: number;
}

function inferTier(reg: RendererRegistration): RendererTier {
  if (reg.tier) return reg.tier;
  if (reg.protocol) return "protocol";
  if (reg.trait) return "trait";
  return "raw";
}

function matchesProtocolAndTrait(
  reg: RendererRegistration,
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
  // Later registration breaks exact ties so overrides win cleanly.
  return b.item.registrationOrder - a.item.registrationOrder;
}

function makeLegacyBlock(id: string, key: string, lines: string[]): DocumentBlock {
  return {
    id,
    key,
    render: () => legacyLines(lines),
  };
}

function renderRawEntryFallback(
  entry: StateEntryRecord,
  ctx: TuiRenderContext,
): DocumentBlock[] {
  const lines = [
    `${paint(ctx.palette.accent, `#${entry.entry_seq}`)} ${ANSI.bold}${entry.kind}${ANSI.reset} ${paint(ctx.palette.muted, entry.entry_id.slice(0, 10))}`,
    `  ${paint(ctx.palette.muted, compactJson(entry.data, Math.max(20, ctx.cols - 4)))}`,
  ];
  return [makeLegacyBlock(entry.entry_id, `${entry.entry_id}:${ctx.theme}:${ctx.rawMode}`, lines)];
}

function renderRawEphemeralFallback(
  eph: EphemeralCallState,
  ctx: TuiRenderContext,
): DocumentBlock[] {
  const line = `${paint(ctx.palette.warning, `[ephemeral:${eph.kind}]`)} ${eph.callId} ${compactJson(eph, Math.max(20, ctx.cols - 24))}`;
  return [makeLegacyBlock(eph.callId, `${eph.callId}:${eph.lastChunkIndex}:${ctx.theme}:${ctx.rawMode}`, [line])];
}

interface RegisteredService<T> {
  readonly reg: T;
  readonly registrationOrder: number;
}

function compareServices<T extends { priority?: number }>(
  a: RegisteredService<T>,
  b: RegisteredService<T>,
): number {
  const prioDiff = (b.reg.priority ?? 0) - (a.reg.priority ?? 0);
  if (prioDiff !== 0) return prioDiff;
  return b.registrationOrder - a.registrationOrder;
}

/**
 * Tiered extension & renderer registry for the Duya TUI.
 *
 * Renderers are strictly ordered by `(matchTier, specificity, priority, registrationOrder)`
 * so a high-priority trait renderer can never override a protocol-specific renderer.
 */
export class TuiExtensionRegistry {
  private readonly renderers: RegisteredRenderer[] = [];
  private readonly markdownRenderers: Array<RegisteredService<MarkdownRendererRegistration>> = [];
  private readonly codeFenceRenderers: Array<RegisteredService<CodeFenceRendererRegistration>> = [];
  private readonly imageRenderers: Array<RegisteredService<ImageRendererRegistration>> = [];
  private readonly linkHandlers: Array<RegisteredService<LinkHandlerRegistration>> = [];
  private readonly shells: Array<RegisteredService<TuiShellRegistration>> = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly protocolExtensions: Array<RegisteredService<TuiProtocolExtension<any> & { priority?: number }>> = [];
  private readonly themeOverrides: Array<Partial<AnsiPalette>> = [];
  private readonly protocolTraits = new Map<string, string[]>();
  private readonly commands: TuiExtensionCommand[] = [];
  private readonly composerInputs = new Map<string,ComposerInputContribution>();
  private readonly keybindings: TuiKeybindingRegistration[] = [];
  private readonly interactionHandlers = new Map<string, TuiInteractionHandlerRegistration>();
  private readonly hostAuthorizedInteractions = new Map<string, TuiHostAuthorizedInteractionRegistration>();
  private readonly sessionCapabilities = new Map<string, TuiSessionCapabilityRegistration[]>();
  private seq = 0;

  registerExtension(ext: TuiExtension): void {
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
      registerProtocolExtension: (protocolExt) => this.registerProtocolExtension(protocolExt),
      registerComposerInput: contribution => {
        if (!this.composerInputs.has(contribution.protocol)) this.composerInputs.set(contribution.protocol,contribution);
      },
      registerCommand: (cmd) => this.commands.push(cmd),
      registerKeybinding: (kb) => this.keybindings.push(kb),
      registerMarkdownRenderer: (reg) => this.registerMarkdownRenderer(reg),
      registerCodeFenceRenderer: (reg) => this.registerCodeFenceRenderer(reg),
      registerImageRenderer: (reg) => this.registerImageRenderer(reg),
      registerLinkHandler: (reg) => this.registerLinkHandler(reg),
      registerShell: (reg) => this.registerShell(reg),
      registerInteractionHandler: (reg) => this.interactionHandlers.set(reg.uiKind, reg),
      registerHostAuthorizedInteraction: (reg) => this.hostAuthorizedInteractions.set(JSON.stringify([reg.protocol, reg.uiKind]), reg),
      registerSessionCapability: (reg) => {
        const existing = this.sessionCapabilities.get(reg.protocol) ?? [];
        existing.push(reg);
        this.sessionCapabilities.set(reg.protocol, existing);
      },
    });
  }

  registerExtensions(extensions: ReadonlyArray<TuiExtension>): void {
    const sorted = [...extensions].sort((a, b) => {
      const orderDiff = (a.order ?? 100) - (b.order ?? 100);
      return orderDiff !== 0 ? orderDiff : a.name.localeCompare(b.name);
    });
    for (const ext of sorted) {
      this.registerExtension(ext);
    }
  }

  registerRenderer(reg: RendererRegistration): void {
    this.renderers.push({
      reg,
      tier: inferTier(reg),
      registrationOrder: ++this.seq,
    });
  }

  registerMarkdownRenderer(reg: MarkdownRendererRegistration): void {
    this.markdownRenderers.push({ reg, registrationOrder: ++this.seq });
  }

  registerCodeFenceRenderer(reg: CodeFenceRendererRegistration): void {
    this.codeFenceRenderers.push({ reg, registrationOrder: ++this.seq });
  }

  registerImageRenderer(reg: ImageRendererRegistration): void {
    this.imageRenderers.push({ reg, registrationOrder: ++this.seq });
  }

  registerLinkHandler(reg: LinkHandlerRegistration): void {
    this.linkHandlers.push({ reg, registrationOrder: ++this.seq });
  }

  registerShell(reg: TuiShellRegistration): void {
    this.shells.push({ reg, registrationOrder: ++this.seq });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  registerProtocolExtension<TState = unknown>(ext: TuiProtocolExtension<TState>): void {
    this.protocolExtensions.push({
      reg: ext as TuiProtocolExtension<any> & { priority?: number },
      registrationOrder: ++this.seq,
    });
  }

  resolveCodeFence(lang: string, code: string, width: number): StyledLine[] | null {
    const candidates = this.codeFenceRenderers
      .filter((item) => !item.reg.languages || item.reg.languages.includes(lang))
      .sort(compareServices);
    for (const item of candidates) {
      const lines = item.reg.render(lang, code, width);
      if (lines) return lines;
    }
    return null;
  }

  resolveMarkdownService(options?: {
    bindingId?: string;
    onInvalidate?: () => void;
  }): MarkdownService {
    const onInvalidate = options?.onInvalidate ?? (() => {});
    const bindingId = options?.bindingId;
    let selected: MarkdownRendererRegistration | undefined;
    if (bindingId) {
      const matching = this.markdownRenderers
        .filter((item) => item.reg.id === bindingId)
        .sort(compareServices);
      selected = matching[0]?.reg;
    }
    if (!selected && this.markdownRenderers.length > 0) {
      selected = [...this.markdownRenderers].sort(compareServices)[0]?.reg;
    }
    if (!selected) {
      return createPlainTextMarkdownService();
    }
    return adaptMarkdownRegistration(
      selected,
      onInvalidate,
      (lang, code, width) => this.resolveCodeFence(lang, code, width),
    );
  }

  resolveImageRenderer(
    caps: TerminalCapabilities,
    bindingId?: string,
  ): ImageRendererRegistration | null {
    if (bindingId) {
      const matching = this.imageRenderers
        .filter((item) => item.reg.id === bindingId && item.reg.isSupported(caps))
        .sort(compareServices);
      if (matching[0]) return matching[0].reg;
    }
    const supported = this.imageRenderers
      .filter((item) => item.reg.isSupported(caps))
      .sort(compareServices);
    return supported[0]?.reg ?? null;
  }

  async handleLink(target: LinkTarget, ctx: LinkHandlerContext): Promise<boolean> {
    const candidates = [...this.linkHandlers].sort(compareServices);
    for (const item of candidates) {
      if (!item.reg.match(target, ctx.id)) continue;
      const handled = await item.reg.handle(target, ctx);
      if (handled) return true;
    }
    return false;
  }

  resolveShell(shellId?: string): TuiShellRegistration | null {
    if (shellId) {
      const matching = this.shells
        .filter((item) => item.reg.id === shellId)
        .sort(compareServices);
      if (matching[0]) return matching[0].reg;
    }
    return [...this.shells].sort(compareServices)[0]?.reg ?? null;
  }

  resolveProtocolExtension(
    protocol: string | null,
    traits: ReadonlyArray<string> = [],
  ): TuiProtocolExtension<unknown> | null {
    const compareProto = (
      a: RegisteredService<TuiProtocolExtension<unknown> & { priority?: number }>,
      b: RegisteredService<TuiProtocolExtension<unknown> & { priority?: number }>,
    ) => {
      const orderDiff = (a.reg.order ?? 100) - (b.reg.order ?? 100);
      if (orderDiff !== 0) return orderDiff;
      return b.registrationOrder - a.registrationOrder;
    };
    if (protocol) {
      const exact = this.protocolExtensions
        .filter((item) => item.reg.protocol === protocol)
        .sort(compareProto);
      if (exact[0]) return exact[0].reg;
    }
    const resolvedTraits = this.resolveTraits(protocol, traits);
    if (resolvedTraits.length > 0) {
      const traitMatch = this.protocolExtensions
        .filter((item) => resolvedTraits.includes(item.reg.protocol))
        .sort(compareProto);
      if (traitMatch[0]) return traitMatch[0].reg;
    }
    const fallback = this.protocolExtensions
      .filter((item) => item.reg.protocol === "*")
      .sort(compareProto);
    return fallback[0]?.reg ?? null;
  }

  disposeServices(): void {
    for (const item of this.imageRenderers) {
      item.reg.dispose?.();
    }
  }

  getThemeOverrides(): Partial<AnsiPalette> {
    return Object.assign({}, ...this.themeOverrides);
  }

  resolveComposerInput(protocol:string|null) {return protocol?this.composerInputs.get(protocol):undefined;}

  /** Host-side handler for one interaction `uiKind`, or undefined when none is registered. */
  resolveInteractionHandler(uiKind: string): TuiInteractionHandlerRegistration | undefined {
    return this.interactionHandlers.get(uiKind);
  }

  /**
   * Interaction whose approval the host performs.
   *
   * The agent declares the proposal shape; the host keeps the authorization
   * decision and the effect, so declaring this never grants an agent the
   * ability to install anything itself.
   */
  resolveHostAuthorizedInteraction(protocol: string | null, uiKind: string): TuiHostAuthorizedInteractionRegistration | undefined {
    return this.hostAuthorizedInteractions.get(JSON.stringify([protocol, uiKind]));
  }

  /** Session capability contributed by an extension for this protocol. */
  resolveSessionCapability(protocol: string | null, id: string): TuiSessionCapabilityRegistration | undefined {
    if (!protocol) return undefined;
    return this.sessionCapabilities.get(protocol)?.find((capability) => capability.id === id);
  }

  /** Every session capability contributed for this protocol, in registration order. */
  listSessionCapabilities(protocol: string | null): readonly TuiSessionCapabilityRegistration[] {
    if (!protocol) return [];
    return this.sessionCapabilities.get(protocol) ?? [];
  }

  getCommands(): readonly TuiExtensionCommand[] {
    return this.commands;
  }

  getKeybindings(): readonly TuiKeybindingRegistration[] {
    return this.keybindings;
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

  resolveTraits(
    protocol: string | null,
    traits: ReadonlyArray<string>,
  ): ReadonlyArray<string> {
    if (traits.length > 0 || !protocol) return traits;
    return this.protocolTraits.get(protocol) ?? traits;
  }

  createContext(
    base: Omit<TuiRenderContext, "renderToolCall" | "renderToolResult">,
  ): TuiRenderContext {
    const resolvedTraits = this.resolveTraits(base.protocol, base.traits);
    const ctx: TuiRenderContext = {
      ...base,
      traits: resolvedTraits,
      renderToolCall: (name, input) => this.resolveToolCallBlocks(name, input, ctx),
      renderToolResult: (entry) => this.resolveToolResultBlocks(entry, ctx),
    };
    return ctx;
  }

  resolveEntryBlocks(entry: StateEntryRecord, ctx: TuiRenderContext): DocumentBlock[] {
    if (!ctx.rawMode) {
      const candidates = this.selectCandidates(ctx.protocol, ctx.traits, (item) => {
        if (!item.reg.renderEntry) return null;
        if (item.reg.entryKind && item.reg.entryKind !== entry.kind) return null;
        return item.reg.entryKind ? 1 : 0;
      });
      for (const item of candidates) {
        const out = item.reg.renderEntry?.(entry, ctx);
        if (out) return out;
      }
    }
    return renderRawEntryFallback(entry, ctx);
  }

  resolveToolCallBlocks(
    name: string,
    input: Record<string, unknown>,
    ctx: TuiRenderContext,
  ): DocumentBlock[] {
    const candidates = this.selectCandidates(ctx.protocol, ctx.traits, (item) => {
      if (!item.reg.renderToolCall) return null;
      if (item.reg.toolName && item.reg.toolName !== name) return null;
      return item.reg.toolName ? 1 : 0;
    });
    for (const item of candidates) {
      const out = item.reg.renderToolCall?.(name, input, ctx);
      if (out) return out;
    }
    const width = Math.max(20, ctx.cols - 4);
    const line = `  ${paint(ctx.palette.thinking, `> ${name}`)} ${paint(
      ctx.palette.muted,
      compactJson(input, Math.max(16, width - name.length - 4)),
    )}`;
    return [makeLegacyBlock(`tc:${name}`, `${name}:${ctx.theme}:${JSON.stringify(input)}`, [line])];
  }

  resolveToolResultBlocks(
    entry: Parameters<TuiRenderContext["renderToolResult"]>[0],
    ctx: TuiRenderContext,
  ): DocumentBlock[] {
    const candidates = this.selectCandidates(ctx.protocol, ctx.traits, (item) => {
      if (!item.reg.renderToolResult) return null;
      if (item.reg.toolName && item.reg.toolName !== entry.toolName) return null;
      return item.reg.toolName ? 1 : 0;
    });
    for (const item of candidates) {
      const out = item.reg.renderToolResult?.(entry, ctx);
      if (out) return out;
    }
    const icon = entry.ok ? paint(ctx.palette.success, "✓") : paint(ctx.palette.error, "✗");
    const width = Math.max(20, ctx.cols - 6);
    const line = !entry.ok
      ? `  ${icon} ${paint(ctx.palette.error, `${entry.toolName}: ${entry.error ?? "failed"}`)}`
      : `  ${icon} ${paint(
          ctx.palette.muted,
          `${entry.toolName}: ${compactJson(entry.output, Math.max(16, width - entry.toolName.length - 2))}`,
        )}`;
    return [makeLegacyBlock(`tr:${entry.toolCallId}`, `${entry.toolCallId}:${ctx.theme}`, [line])];
  }

  resolveEphemeralBlocks(
    eph: EphemeralCallState,
    ctx: TuiRenderContext,
  ): DocumentBlock[] {
    if (!ctx.rawMode) {
      const candidates = this.selectCandidates(ctx.protocol, ctx.traits, (item) =>
        item.reg.renderEphemeral ? 0 : null,
      );
      for (const item of candidates) {
        const out = item.reg.renderEphemeral?.(eph, ctx);
        if (out) return out;
      }
    }
    return renderRawEphemeralFallback(eph, ctx);
  }

  resolveWidgetBlocks(
    key: string,
    payload: WidgetPresentation,
    ctx: TuiRenderContext,
  ): DocumentBlock[] {
    const candidates = this.selectCandidates(ctx.protocol, ctx.traits, (item) => {
      if (!item.reg.renderWidget) return null;
      if (item.reg.widgetKey && item.reg.widgetKey !== key) return null;
      return item.reg.widgetKey ? 1 : 0;
    });
    for (const item of candidates) {
      const out = item.reg.renderWidget?.(key, payload, ctx);
      if (out) return out;
    }
    return [];
  }

  resolveInteractionLines(
    req: InteractionPresentation,
    protocol: string | null,
    traits: ReadonlyArray<string>,
    cols: number,
    palette: AnsiPalette,
  ): StyledLine[] {
    const resolvedTraits = this.resolveTraits(protocol, traits);
    const candidates = this.selectCandidates(protocol, resolvedTraits, (item) => {
      if (!item.reg.renderInteraction) return null;
      if (item.reg.uiKind && item.reg.uiKind !== req.uiKind) return null;
      return item.reg.uiKind ? 1 : 0;
    });
    for (const item of candidates) {
      const out = item.reg.renderInteraction?.(req, cols, palette);
      if (out) return out;
    }
    return [
      {
        spans: [
          { text: `[${req.uiKind}] `, style: { fg: "warning", bold: true } },
          { text: compactJson(req.payload, Math.max(20, cols - req.uiKind.length - 6)), style: { fg: "muted" } },
        ],
      },
      {
        spans: [{ text: "Type your response and press Enter, or /cancel", style: { fg: "muted" } }],
      },
    ];
  }

  resolveInteractionResponse(
    req: InteractionPresentation,
    protocol: string | null,
    traits: ReadonlyArray<string>,
    rawInput: string,
  ): JsonValue {
    const resolvedTraits = this.resolveTraits(protocol, traits);
    const candidates = this.selectCandidates(protocol, resolvedTraits, (item) => {
      if (!item.reg.formatInteractionResponse) return null;
      if (item.reg.uiKind && item.reg.uiKind !== req.uiKind) return null;
      return item.reg.uiKind ? 1 : 0;
    });
    for (const item of candidates) {
      const out = item.reg.formatInteractionResponse?.(req, rawInput);
      if (out !== undefined) return out;
    }
    return rawInput;
  }
}
