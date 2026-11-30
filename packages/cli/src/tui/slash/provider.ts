/**
 * packages/cli/src/tui/slash/provider.ts
 *
 * `/provider` — add a model provider, or change what an existing one points at.
 *
 * The Host owns both halves: the `[providers.*]` tables in `config.toml` and the
 * key under `providers.<id>.apiKey` in `secrets.json`. Nothing here reads or
 * writes either file. No type crossing this boundary carries a key inward (it is
 * write-only) or outward (only `hasApiKey` and a mask), so the terminal never
 * holds a credential it could leak into a scrollback or a log line.
 *
 * Host validates the candidate before writing. Failed probes preserve both
 * configuration and credentials without returning old keys to the CLI.
 *
 * ## Why every write echoes the whole row
 *
 * `HostProviderWriteInput`'s declared fields are REPLACED, not merged — omitting
 * `alias` clears it. A command that sent only the field it changed would blank
 * every other one, so the writers below start from the row they read and overlay
 * the one field the user edited. Every write also echoes the list's `revision`,
 * which turns "someone else changed the file between my read and my write" into a
 * refusal instead of a silent overwrite.
 */

import {
  BUILTIN_CATALOG,
  PRESET_GROUP_ORDER,
  presetDomain,
  resolveCatalogGroup,
  type ProviderCatalogEntry,
  type ProviderOAuthId,
} from '@duya/ai';
import type {
  HostProviderDetail,
  HostProviderList,
  HostProviderOAuthMethod,
  HostProviderOAuthSessionStatus,
  HostProviderTestResult,
  HostProviderWriteInput,
} from '@duya/agent-protocol';
import type { TuiChoice } from '../TUIApp.js';
import { describeError } from './shared.js';
import type { TuiSlashCommandDef, TuiSlashContext, TuiSlashOutcome } from './types.js';

/**
 * The provider types the Host can actually resolve.
 *
 * `mapProviderType` in `worker-config/file-config.ts` maps exactly these to a
 * wire protocol and returns `undefined` for anything else — a provider saved
 * under a type outside this list would list, probe and then fail to build a
 * client at run time. The wizard therefore offers this list rather than free
 * text.
 */
const PROVIDER_TYPES: readonly TuiChoice[] = [
  {
    label: 'openai-compatible',
    value: 'openai-compatible',
    description: 'Chat Completions — most third-party and self-hosted endpoints',
  },
  {
    label: 'anthropic',
    value: 'anthropic',
    description: 'Claude Messages API',
  },
  {
    label: 'openrouter',
    value: 'openrouter',
    description: 'OpenRouter aggregation',
  },
];

type ProviderType = 'openai-compatible' | 'openai-codex' | 'openai-responses' | 'anthropic' | 'openrouter';

const PROVIDER_TYPE_BY_PROTOCOL: Partial<Record<ProviderCatalogEntry['protocol'], ProviderType>> = {
  'openai-chat': 'openai-compatible',
  'openai-responses': 'openai-responses',
  anthropic: 'anthropic',
  openrouter: 'openrouter',
};

interface ProviderSetupPreset {
  readonly entry: ProviderCatalogEntry;
  readonly providerType: ProviderType;
}

/** Presets whose wire protocol can be represented by the Host provider contract. */
function providerSetupPresets(): readonly ProviderSetupPreset[] {
  const raw = BUILTIN_CATALOG.list().flatMap((entry) => {
    if (entry.category === 'media') return [];
    if (entry.providerCategory === 'custom') return [];
    const providerType: ProviderType | undefined =
      entry.id === 'openai-codex'
        ? 'openai-codex'
        : PROVIDER_TYPE_BY_PROTOCOL[entry.protocol];
    return providerType === undefined ? [] : [{ entry, providerType }];
  });
  const groupRank = (entry: ProviderCatalogEntry): number => {
    const g = resolveCatalogGroup(entry);
    if (!g) return PRESET_GROUP_ORDER.length;
    const idx = PRESET_GROUP_ORDER.indexOf(g);
    return idx === -1 ? PRESET_GROUP_ORDER.length : idx;
  };
  return [...raw].sort((a, b) => groupRank(a.entry) - groupRank(b.entry));
}

/** `[providers.<id>]` is a TOML table key, so an id has to survive as one. */
const PROVIDER_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]*$/u;

/**
 * A write gathered one answer at a time.
 *
 * `HostProviderWriteInput` is readonly because it crosses the wire; this is the
 * mutable shape the edit form fills in before handing it over once. A mutable
 * object is assignable to the readonly protocol type, so the draft never needs
 * a cast at the boundary.
 */
interface ProviderDraft {
  providerId: string;
  name: string;
  alias: string;
  providerType: string;
  baseUrl: string;
  models: readonly string[];
  defaultModel: string;
  expectedRevision: string;
  apiKey?: string;
}

/** Models reach the Host as a list, and people type them as a string. */
function splitModels(raw: string): readonly string[] {
  return [...new Set(raw.split(/[,\n]/u).map((id) => id.trim()).filter(Boolean))];
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/** What the vendor said about the connection, in one line the user can act on. */
function describeProbe(result: HostProviderTestResult): string {
  const models = result.modelIds?.length ?? 0;
  const latency = `${result.latencyMs} ms`;
  return result.message ? `${result.message} (${latency})` : `${models} models · ${latency}`;
}

/** The preset entry a configured provider most likely came from. */
function presetFor(detail: HostProviderDetail) {
  const entries = BUILTIN_CATALOG.list();
  return (
    entries.find((entry) => entry.baseUrl === detail.baseUrl) ??
    entries.find((entry) => entry.name.toLowerCase() === detail.name.toLowerCase())
  );
}

/**
 * Ask for the model list, offering what the vendor ships as the starting point.
 *
 * Two sources feed the default: the provider's own presets from `@duya/ai`
 * (refreshed on a schedule, so a vendor's new models arrive without an edit to
 * this file) and whatever the endpoint just reported. Both are only a
 * suggestion — the field is plain text, because `enabled_models` is a
 * hand-written list and a provider may serve ids neither source knows.
 */
async function promptModels(
  ctx: TuiSlashContext,
  detail: HostProviderDetail,
  probed: readonly string[] | undefined,
): Promise<readonly string[] | undefined> {
  const preset = presetFor(detail);
  const candidates = [
    ...new Set([
      ...detail.models,
      ...(probed ?? []),
      ...(preset?.defaultModels.map((model) => model.modelId) ?? []),
    ]),
  ];
  const initial = candidates.length > 0 ? candidates : detail.models;
  const answer = await ctx.tui.promptText?.(
    `Models for ${detail.name} (comma separated)`,
    {
      initialValue: initial.join(', '),
      placeholder: 'gpt-4o, gpt-4o-mini',
    },
  );
  if (answer === null || answer === undefined) return undefined;
  const models = splitModels(answer);
  if (models.length === 0) {
    ctx.tui.printError('At least one model is required.');
    return undefined;
  }
  return models;
}

/** Save config independently; some providers cannot be validated by listing models. */
async function writeProvider(
  ctx: TuiSlashContext,
  input: HostProviderWriteInput,
  previous: HostProviderDetail | undefined,
  successNote?: string,
): Promise<boolean> {
  try {
    const saved = await ctx.client.upsertProvider(input);
    const providerId = saved.provider.providerId;
    ctx.tui.printNotice(
      // Keyed on whether a row was replaced, not on whether the input carried
      // an id: the wizard names the id it is about to create, so an absent
      // `providerId` would report every new provider as an update.
      [
        `${previous === undefined ? 'Added' : 'Updated'} ${saved.provider.name} (${providerId})`,
        saved.probeMessage,
        successNote,
      ]
        .filter(Boolean)
        .join(' · '),
    );
    return true;
  } catch (error) {
    ctx.tui.printError(describeError(error));
    return false;
  }
}

/** Wait for a Host OAuth session to reach a terminal state. */
async function pollOAuthCompletion(
  ctx: TuiSlashContext,
  sessionId: string,
  maxWaitMs = 180_000,
): Promise<HostProviderOAuthSessionStatus> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const status = await ctx.client.getProviderOAuthStatus(sessionId);
    if (status.state !== 'pending') return status;
  }
  return await ctx.client.cancelProviderOAuth(sessionId);
}

/** Pi-style interactive OAuth login flow backed by Host OAuth service. */
async function runOAuthLogin(
  ctx: TuiSlashContext,
  oauthProviderId: ProviderOAuthId,
): Promise<boolean> {
  let method: HostProviderOAuthMethod = 'browser';
  if (oauthProviderId === 'openai-codex') {
    const pickedMethod = await ctx.tui.choose('OpenAI Codex sign-in method', [
      {
        label: 'Browser sign-in (ChatGPT Plus / Pro)',
        value: 'browser',
        description: 'Open browser and capture local callback (or paste redirect URL)',
      },
      {
        label: 'Device code (headless / SSH)',
        value: 'device_code',
        description: 'Display a one-time code to enter at auth.openai.com/codex/device',
      },
    ]);
    if (pickedMethod === null) return false;
    method = pickedMethod as HostProviderOAuthMethod;
  }

  let session: HostProviderOAuthSessionStatus;
  try {
    session = await ctx.client.startProviderOAuth({
      oauthProviderId,
      method,
      setAsDefault: true,
      openBrowser: method === 'browser',
    });
  } catch (error) {
    ctx.tui.printError(describeError(error));
    return false;
  }

  if (session.state === 'failed') {
    ctx.tui.printError(session.error ?? 'OAuth sign-in failed.');
    return false;
  }

  if (session.userCode && session.verificationUri) {
    ctx.tui.printNotice(
      `Open ${session.verificationUri} and enter code: ${session.userCode}`,
    );
  } else if (session.authorizeUrl) {
    ctx.tui.printNotice(`Authorize URL: ${session.authorizeUrl}`);
  }

  let finalStatus = session;
  if (session.state === 'pending') {
    if (method === 'device_code') {
      ctx.tui.printNotice('Waiting for device authorization…');
      finalStatus = await pollOAuthCompletion(ctx, session.sessionId);
    } else {
      const mode = await ctx.tui.choose('Complete browser authorization', [
        {
          label: 'Wait for automatic browser callback',
          value: 'wait',
          description: 'Recommended when browser is on this machine',
        },
        {
          label: 'Paste redirect URL or authorization code',
          value: 'paste',
          description: 'Use over SSH or when localhost callback cannot be reached',
        },
        {
          label: 'Cancel sign-in',
          value: 'cancel',
          description: 'Abort and close the callback listener',
        },
      ]);
      if (mode === null || mode === 'cancel') {
        await ctx.client.cancelProviderOAuth(session.sessionId).catch(() => {});
        ctx.tui.printNotice('OAuth sign-in cancelled.');
        return false;
      }
      if (mode === 'paste') {
        const pasted = await ctx.tui.promptText?.('Redirect URL or code', {
          placeholder: session.redirectUri ?? 'http://localhost:1455/auth/callback?code=...',
        });
        if (!pasted || !pasted.trim()) {
          await ctx.client.cancelProviderOAuth(session.sessionId).catch(() => {});
          return false;
        }
        try {
          finalStatus = await ctx.client.submitProviderOAuthInput({
            sessionId: session.sessionId,
            input: pasted.trim(),
          });
        } catch (error) {
          ctx.tui.printError(describeError(error));
          return false;
        }
      } else {
        ctx.tui.printNotice('Waiting for browser sign-in callback…');
        finalStatus = await pollOAuthCompletion(ctx, session.sessionId);
      }
    }
  }

  if (finalStatus.state === 'completed') {
    const models = finalStatus.injectedModels ?? [];
    const preview = models.slice(0, 4).join(', ');
    ctx.tui.printNotice(
      `✓ Signed in to ${finalStatus.providerId ?? oauthProviderId} · ${models.length} models injected${preview ? ` (${preview}${models.length > 4 ? ', …' : ''})` : ''}. Use /model to switch.`,
    );
    return true;
  }

  ctx.tui.printError(finalStatus.error ?? finalStatus.message ?? 'OAuth sign-in did not complete.');
  return false;
}

/** Walk the questions a new provider needs, then save and probe it. */
async function addProvider(ctx: TuiSlashContext, list: HostProviderList): Promise<void> {
  const promptText = ctx.tui.promptText?.bind(ctx.tui);
  if (promptText === undefined) {
    ctx.tui.printError('This terminal cannot prompt for provider details.');
    return;
  }

  const presets = providerSetupPresets();
  const configuredIds = new Set(list.providers.map((p) => p.providerId));
  const selectedPresetId = await ctx.tui.choose('Provider', [
    ...presets.map(({ entry }) => {
      const authTag = entry.oauthProviderId
        ? entry.authTypes.length === 1 && entry.authTypes[0] === 'oauth'
          ? '[OAuth]'
          : '[OAuth / API key]'
        : entry.isLocal
          ? '[local]'
          : '[API key]';
      const configuredTag = configuredIds.has(entry.id) ? ' ✓ configured' : '';
      const domain = presetDomain(entry);
      return {
        label: `${entry.name} ${authTag}${configuredTag}`,
        value: entry.id,
        description: [domain || entry.baseUrl, entry.descriptionZh].filter(Boolean).join(' · '),
      };
    }),
    ...PROVIDER_TYPES.map((type) => ({
      label: `Custom ${type.label}`,
      value: type.value,
      description: 'Enter the endpoint, models, and key manually',
    })),
  ]);
  if (selectedPresetId === null) return;
  const preset = presets.find(({ entry }) => entry.id === selectedPresetId);

  // If the selected preset supports OAuth, offer OAuth sign-in directly (or immediately for OAuth-only presets).
  if (preset?.entry.oauthProviderId) {
    const isOAuthOnly =
      preset.entry.authTypes.length === 1 && preset.entry.authTypes[0] === 'oauth';
    if (isOAuthOnly) {
      await runOAuthLogin(ctx, preset.entry.oauthProviderId);
      return;
    }
    const authChoice = await ctx.tui.choose(`${preset.entry.name} authentication`, [
      {
        label: `Sign in with ${preset.entry.name} (OAuth)`,
        value: 'oauth',
        description: 'Open browser to authorize and automatically inject credentials',
      },
      {
        label: 'Enter API key manually',
        value: 'api_key',
        description: 'Paste an existing API key',
      },
    ]);
    if (authChoice === null) return;
    if (authChoice === 'oauth') {
      await runOAuthLogin(ctx, preset.entry.oauthProviderId);
      return;
    }
  }

  const customProviderType = PROVIDER_TYPES.some((type) => type.value === selectedPresetId)
    ? selectedPresetId as ProviderType
    : undefined;
  const providerType = preset?.providerType ?? customProviderType;
  if (providerType === undefined) return;

  const rawId = preset === undefined
    ? await promptText('Provider id', { placeholder: 'deepseek' })
    : preset.entry.id;
  if (rawId === null) return;
  const providerId = rawId.trim();
  if (!PROVIDER_ID_PATTERN.test(providerId)) {
    ctx.tui.printError('A provider id starts with a letter and holds only letters, digits, ".", "_" or "-".');
    return;
  }
  if (list.providers.some((provider) => provider.providerId === providerId)) {
    ctx.tui.printError(`${providerId} already exists. Use /provider ${providerId} to change it.`);
    return;
  }

  const rawName = preset === undefined
    ? await promptText('Display name', { initialValue: providerId })
    : preset.entry.name;
  if (rawName === null) return;
  const name = rawName.trim() || providerId;

  const rawBaseUrl = preset === undefined || !preset.entry.baseUrl || preset.entry.baseUrl.includes('<')
    ? await promptText('Base URL', {
        initialValue: preset?.entry.baseUrl ?? '',
        placeholder: 'https://api.example.com/v1',
      })
    : preset.entry.baseUrl;
  if (rawBaseUrl === null) return;
  const baseUrl = rawBaseUrl.trim();
  if (!isHttpUrl(baseUrl)) {
    ctx.tui.printError('Base URL must use http or https.');
    return;
  }

  const presetModelDefault = preset?.entry.defaultModels.map((model) => model.modelId).join(', ') ?? '';
  const rawModels = preset === undefined || presetModelDefault.length === 0
    ? await promptText('Models (comma separated)', { placeholder: 'gpt-4o, gpt-4o-mini' })
    : presetModelDefault;
  if (rawModels === null) return;
  const models = splitModels(rawModels);
  if (models.length === 0) {
    ctx.tui.printError('At least one model is required.');
    return;
  }

  let apiKey: string | undefined;
  if (!preset?.entry.isLocal) {
    const rawApiKey = await promptText('API key', { secret: true, placeholder: 'sk-…' });
    if (rawApiKey === null) return;
    apiKey = rawApiKey.trim();
    if (apiKey.length === 0) {
      ctx.tui.printError('An API key is required for a new provider.');
      return;
    }
  }

  await writeProvider(
    ctx,
    {
      providerId,
      name,
      providerType,
      baseUrl,
      models,
      defaultModel: models[0],
      ...(apiKey !== undefined ? { apiKey } : {}),
    },
    undefined,
    'API key not verified; send a message to test it.',
  );
}

/** Change one field of an existing provider, or just probe it. */
async function changeProvider(
  ctx: TuiSlashContext,
  list: HostProviderList,
  detail: HostProviderDetail,
): Promise<void> {
  const promptText = ctx.tui.promptText?.bind(ctx.tui);
  if (promptText === undefined) {
    ctx.tui.printError('This terminal cannot prompt for provider details.');
    return;
  }

  const key = detail.hasApiKey ? `key ${detail.maskedApiKey}` : 'no key';
  const action = await ctx.tui.choose(`Edit ${detail.name}`, [
    ...(detail.oauthProviderId
      ? [
          {
            label: 'Re-authenticate (OAuth)',
            value: 'oauth-login',
            description: 'Refresh or re-authorize via third-party login',
          },
          {
            label: 'Logout (clear OAuth tokens)',
            value: 'oauth-logout',
            description: 'Remove stored OAuth credentials for this provider',
          },
        ]
      : []),
    ...(!detail.isDefault
      ? [
          {
            label: 'Set as default',
            value: 'set-default',
            description: 'Make this the active default provider',
          },
        ]
      : []),
    {
      label: 'Model list',
      value: 'models',
      description: `${detail.models.length} enabled · ${detail.models.slice(0, 3).join(', ') || 'none'}`,
    },
    { label: 'Base URL', value: 'baseUrl', description: detail.baseUrl },
    { label: 'API key', value: 'apiKey', description: key },
    {
      label: 'Alias',
      value: 'alias',
      description: detail.alias ?? 'not set',
    },
    {
      label: 'Test connection',
      value: 'test',
      description: 'Probe the endpoint with the stored key',
    },
  ]);
  if (action === null) return;

  if (action === 'oauth-login' && detail.oauthProviderId) {
    await runOAuthLogin(ctx, detail.oauthProviderId);
    return;
  }
  if (action === 'oauth-logout') {
    try {
      await ctx.client.logoutProviderOAuth(detail.providerId);
      ctx.tui.printNotice(`Logged out of ${detail.name}.`);
    } catch (error) {
      ctx.tui.printError(describeError(error));
    }
    return;
  }
  if (action === 'set-default') {
    try {
      await ctx.client.setDefaultProvider(detail.providerId, list.revision);
      ctx.tui.printNotice(`Default provider set to ${detail.name}.`);
    } catch (error) {
      ctx.tui.printError(describeError(error));
    }
    return;
  }

  if (action === 'test') {
    try {
      const probe = await ctx.client.testProvider(detail.providerId);
      if (probe.ok) ctx.tui.printNotice(`${detail.name}: ${describeProbe(probe)}`);
      else ctx.tui.printError(`${detail.name}: ${describeProbe(probe)}`);
    } catch (error) {
      ctx.tui.printError(describeError(error));
    }
    return;
  }

  // Everything below writes, so start from the row as read and overlay one field.
  const draft: ProviderDraft = {
    providerId: detail.providerId,
    name: detail.name,
    alias: detail.alias ?? '',
    providerType: detail.providerType,
    baseUrl: detail.baseUrl,
    models: detail.models,
    defaultModel: detail.defaultModel ?? '',
    expectedRevision: list.revision,
  };

  if (action === 'models') {
    // Probe first: the endpoint's own list is the only source that knows what
    // this key can actually reach. A failed probe is not fatal — the user still
    // gets to edit the list from the presets.
    let probed: readonly string[] | undefined;
    try {
      const result = await ctx.client.testProvider(detail.providerId);
      if (result.ok) probed = result.modelIds;
      else ctx.tui.printError(`Could not reach ${detail.name}; editing from the presets — ${describeProbe(result)}`);
    } catch (error) {
      ctx.tui.printError(`Could not reach ${detail.name}; editing from the presets — ${describeError(error)}`);
    }
    const models = await promptModels(ctx, detail, probed);
    if (models === undefined) return;
    draft.models = models;
    // `defaultModel` is replaced too: keep it only while it is still offered.
    draft.defaultModel =
      detail.defaultModel !== undefined && models.includes(detail.defaultModel)
        ? detail.defaultModel
        : (models[0] ?? '');
  } else if (action === 'baseUrl') {
    const answer = await promptText('Base URL', { initialValue: detail.baseUrl });
    if (answer === null) return;
    const baseUrl = answer.trim();
    if (!isHttpUrl(baseUrl)) {
      ctx.tui.printError('Base URL must use http or https.');
      return;
    }
    draft.baseUrl = baseUrl;
  } else if (action === 'apiKey') {
    const answer = await promptText('New API key', { secret: true, placeholder: 'sk-…' });
    if (answer === null) return;
    const apiKey = answer.trim();
    if (apiKey.length === 0) {
      ctx.tui.printError('An empty key is refused; the stored one is unchanged.');
      return;
    }
    draft.apiKey = apiKey;
  } else if (action === 'alias') {
    const answer = await promptText('Alias (blank clears it)', { initialValue: detail.alias ?? '' });
    if (answer === null) return;
    draft.alias = answer.trim();
  }

  await writeProvider(ctx, draft, detail, 'Provider settings saved; send a message to verify the connection.');
}

async function runProvider(ctx: TuiSlashContext, args: string): Promise<TuiSlashOutcome> {
  // A provider write while a turn streams would swap the row the running turn
  // already resolved against. Every other config command refuses the same way.
  if (ctx.busy) {
    ctx.tui.printError('Provider changes wait for the running turn to finish.');
    return { kind: 'handled' };
  }

  let list: HostProviderList;
  try {
    list = await ctx.client.listProviders();
  } catch (error) {
    ctx.tui.printError(describeError(error));
    return { kind: 'handled' };
  }
  // A malformed config is a reportable state: name the file, do not show "none".
  if (list.error !== undefined) {
    ctx.tui.printError(`${list.error} (${list.configRoot})`);
    return { kind: 'handled' };
  }

  if (list.supportsCandidateValidation !== true) {
    ctx.tui.printError('Update and restart the Host before editing providers.');
    return { kind: 'handled' };
  }
  const requested = args.trim();
  if (requested === 'add') {
    await addProvider(ctx, list);
    return { kind: 'handled' };
  }
  if (requested === 'login' || requested.startsWith('login ')) {
    const target = requested.slice('login'.length).trim().toLowerCase();
    if (target === 'codex' || target === 'openai-codex' || target === 'chatgpt') {
      await runOAuthLogin(ctx, 'openai-codex');
      return { kind: 'handled' };
    }
    if (target === 'openrouter') {
      await runOAuthLogin(ctx, 'openrouter');
      return { kind: 'handled' };
    }
    const pickedOAuth = await ctx.tui.choose('Sign in with OAuth', [
      {
        label: 'OpenAI Codex (ChatGPT Plus / Pro) [subscription]',
        value: 'openai-codex',
        description: 'Sign in with your ChatGPT account to inject Codex models',
      },
      {
        label: 'OpenRouter [account]',
        value: 'openrouter',
        description: 'Authorize via PKCE and inject an OpenRouter API key',
      },
    ]);
    if (pickedOAuth !== null) {
      await runOAuthLogin(ctx, pickedOAuth as ProviderOAuthId);
    }
    return { kind: 'handled' };
  }
  if (requested.length > 0) {
    const named = list.providers.find(
      (provider) => provider.providerId === requested || provider.name === requested,
    );
    if (named === undefined) {
      ctx.tui.printError(`No provider named ${requested}.`);
      return { kind: 'handled' };
    }
    await changeProvider(ctx, list, named);
    return { kind: 'handled' };
  }

  if (list.providers.length === 0) {
    ctx.tui.printNotice(`No providers are configured yet (${list.configRoot}).`);
    await addProvider(ctx, list);
    return { kind: 'handled' };
  }

  const picked = await ctx.tui.choose(
    'Model providers',
    [
      ...list.providers.map((provider) => ({
        label: `${provider.name}${provider.authMode === 'oauth' ? ' [OAuth]' : ''}${provider.isDefault ? ' (default)' : ''}`,
        value: provider.providerId,
        description: [
          provider.providerId,
          provider.providerType,
          `${provider.models.length} models`,
          provider.hasApiKey ? provider.maskedApiKey : 'no key',
        ].join(' · '),
      })),
      {
        label: 'Sign in with OAuth (Codex / OpenRouter)…',
        value: '\u0000login',
        description: 'Log in via ChatGPT Codex or OpenRouter to inject models',
      },
      { label: 'Add a provider…', value: '\u0000add', description: 'Name, endpoint, models and key' },
    ],
  );
  if (picked === null) return { kind: 'handled' };
  if (picked === '\u0000login') {
    const pickedOAuth = await ctx.tui.choose('Sign in with OAuth', [
      {
        label: 'OpenAI Codex (ChatGPT Plus / Pro) [subscription]',
        value: 'openai-codex',
        description: 'Sign in with your ChatGPT account to inject Codex models',
      },
      {
        label: 'OpenRouter [account]',
        value: 'openrouter',
        description: 'Authorize via PKCE and inject an OpenRouter API key',
      },
    ]);
    if (pickedOAuth !== null) {
      await runOAuthLogin(ctx, pickedOAuth as ProviderOAuthId);
    }
    return { kind: 'handled' };
  }
  if (picked === '\u0000add') {
    await addProvider(ctx, list);
    return { kind: 'handled' };
  }
  const detail = list.providers.find((provider) => provider.providerId === picked);
  if (detail === undefined) return { kind: 'handled' };
  await changeProvider(ctx, list, detail);
  return { kind: 'handled' };
}

export const PROVIDER_COMMANDS: readonly TuiSlashCommandDef[] = [
  {
    name: 'provider',
    argsHint: '[add|login|<id>]',
    description: 'Add a model provider, sign in via OAuth, or change one',
    group: 'Settings',
    run: runProvider,
  },
];
