/**
 * packages/ui/src/components/providers/ProviderQuickConnect.tsx
 *
 * Step 2 of the "add/update provider" flow — inspired by VoxDesk's ProviderPresetBar
 * + TextProviderPanel and Pi's OAuth login dialog, built with Duya UI primitives:
 * - Preset bar: icon + name + domain + CN/Intl SettingsSegmented + API key link + Change button
 * - Third-party OAuth login (OpenAI Codex ChatGPT browser/device-code, OpenRouter PKCE)
 *   with automatic model injection and manual redirect URL paste fallback
 * - API key input with clipboard paste, editable Base URL, live model fetch, and connection test
 */

import { useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  BUILTIN_CATALOG,
  catalogFamilyVersions,
  presetDomain,
} from '@duya/ai';
import {
  ArrowClockwiseIcon,
  ArrowLeftIcon,
  ArrowUpRightIcon,
  CheckCircleIcon,
  CircleNotchIcon,
  CopyIcon,
  KeyIcon,
  SpinnerGapIcon,
  XCircleIcon,
} from '@/components/icons';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { SettingsInput, SettingsSegmented } from '@/components/settings/ui';
import { PresetIcon } from '@/components/settings/PresetIcon';
import { useTranslation } from '@/hooks/useTranslation';
import { useApiKeyState } from '@/components/settings/forms/hooks/useApiKeyState';
import { useProviderEditSave } from '@/lib/providers/hooks/useProviderEditSave';
import {
  cancelProviderOAuthIPC,
  fetchProviderModelsIPC,
  getProviderOAuthStatusIPC,
  startProviderOAuthIPC,
  submitProviderOAuthInputIPC,
  testProviderIPC,
  type ProviderOAuthSessionDTO,
} from '@/lib/ipc-client';
import { getPreset, type QuickPreset } from '@/lib/provider-presets';
import type { RendererLlmProviderDTO } from '@/lib/providers/ipc-types';
import { useOpenExternal } from '@/lib/providers/hooks/useOpenExternal';
import { providersQueryKey } from '@/lib/providers/hooks/queryKeys';
import { cn } from '@/lib/utils';

const MAX_MODEL_CHIPS = 8;

export interface ProviderQuickConnectProps {
  preset: QuickPreset;
  /** Existing provider instance matching this preset (update mode). */
  existingProvider?: RendererLlmProviderDTO | null;
  /** Switch to another preset (e.g. CN / Intl region variant). */
  onSelectPreset?: (preset: QuickPreset) => void;
  onBack: () => void;
  /** Navigate to the full `ProviderEditView`. */
  onAdvanced: () => void;
  /** Called after a successful save or OAuth login — lands on the provider list. */
  onConnected: () => void;
}

export function ProviderQuickConnect({
  preset,
  existingProvider,
  onSelectPreset,
  onBack,
  onAdvanced,
  onConnected,
}: ProviderQuickConnectProps) {
  const { t, locale } = useTranslation();
  const isZh = locale !== 'en';
  const queryClient = useQueryClient();
  const { save, isPending: saving } = useProviderEditSave();
  const openExternal = useOpenExternal();

  const isUpdate = !!existingProvider;
  const isOAuthOnly = preset.authStyle === 'oauth';
  const supportsOAuth = !!preset.oauthProviderId;
  const needsApiKey = !isOAuthOnly && preset.fields.includes('api_key');
  const needsBaseUrl = preset.fields.includes('base_url') || preset.isLocal || preset.baseUrl === '';

  const apiKeyState = useApiKeyState({
    masked: existingProvider?.apiKey || undefined,
  });
  const [baseUrl, setBaseUrl] = useState(existingProvider?.baseUrl || preset.baseUrl);
  const [customName, setCustomName] = useState(existingProvider?.name || preset.name);

  // Sync baseUrl when switching region variant
  useEffect(() => {
    setBaseUrl(existingProvider?.baseUrl || preset.baseUrl);
    setCustomName(existingProvider?.name || preset.name);
    setFetchedModels([]);
    setTestResult(null);
    setError(null);
  }, [preset.key, preset.baseUrl, preset.name, existingProvider?.baseUrl, existingProvider?.name]);

  const [error, setError] = useState<string | null>(null);
  const [infoNotice, setInfoNotice] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [fetchedModels, setFetchedModels] = useState<string[]>([]);
  const [testResult, setTestResult] = useState<{
    success: boolean;
    message?: string;
    error?: string;
    suggestion?: string;
  } | null>(null);

  // OAuth flow state
  const [oauthMethod, setOauthMethod] = useState<'browser' | 'device_code'>('browser');
  const [oauthSession, setOauthSession] = useState<ProviderOAuthSessionDTO | null>(null);
  const [oauthBusy, setOauthBusy] = useState(false);
  const [manualOAuthInput, setManualOAuthInput] = useState('');
  const [submittingCode, setSubmittingCode] = useState(false);

  // Poll pending OAuth session until completed / failed / cancelled.
  useEffect(() => {
    if (!oauthSession || oauthSession.state !== 'pending') return;
    let cancelled = false;
    const timer = setInterval(async () => {
      try {
        const next = await getProviderOAuthStatusIPC(oauthSession.sessionId);
        if (cancelled) return;
        setOauthSession(next);
        if (next.state === 'completed') {
          await queryClient.invalidateQueries({ queryKey: providersQueryKey() });
          setOauthBusy(false);
        } else if (next.state === 'failed' || next.state === 'cancelled') {
          setOauthBusy(false);
        }
      } catch {
        // Keep polling while transient errors occur.
      }
    }, 1200);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [oauthSession, queryClient]);

  // Family region variants (CN / Intl)
  const regionVersions = useMemo(() => {
    const entry = BUILTIN_CATALOG.get(preset.key);
    if (!entry) return [];
    const versions = catalogFamilyVersions(entry);
    return versions.length > 1 ? versions : [];
  }, [preset.key]);

  const catalogEntry = useMemo(() => BUILTIN_CATALOG.get(preset.key), [preset.key]);
  const domain = catalogEntry ? presetDomain(catalogEntry) : '';

  const defaultModelIds = useMemo(() => {
    const base = (preset.defaultModels ?? []).map((m) => m.modelId);
    return fetchedModels.length > 0 ? [...new Set([...fetchedModels, ...base])] : base;
  }, [preset.defaultModels, fetchedModels]);
  const firstModel = defaultModelIds[0] ?? '';

  const apiKeyDisplay =
    apiKeyState.keyState === 'cleared'
      ? ''
      : apiKeyState.apiKey || apiKeyState.maskedApiKey;

  const handleStartOAuth = async () => {
    if (!preset.oauthProviderId) return;
    setError(null);
    setInfoNotice(null);
    setOauthBusy(true);
    setManualOAuthInput('');
    try {
      const session = await startProviderOAuthIPC({
        oauthProviderId: preset.oauthProviderId,
        method: preset.oauthProviderId === 'openai-codex' ? oauthMethod : 'browser',
        setAsDefault: true,
        openBrowser: true,
      });
      setOauthSession(session);
      if (session.state === 'completed') {
        await queryClient.invalidateQueries({ queryKey: providersQueryKey() });
        setOauthBusy(false);
      } else if (session.state !== 'pending') {
        setOauthBusy(false);
      }
    } catch (err) {
      setOauthBusy(false);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSubmitManualOAuth = async () => {
    if (!oauthSession || !manualOAuthInput.trim()) return;
    setSubmittingCode(true);
    setError(null);
    try {
      const next = await submitProviderOAuthInputIPC({
        sessionId: oauthSession.sessionId,
        input: manualOAuthInput.trim(),
      });
      setOauthSession(next);
      if (next.state === 'completed') {
        await queryClient.invalidateQueries({ queryKey: providersQueryKey() });
        setOauthBusy(false);
      } else if (next.state !== 'pending') {
        setOauthBusy(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmittingCode(false);
    }
  };

  const handleCancelOAuth = async () => {
    if (!oauthSession) return;
    try {
      const next = await cancelProviderOAuthIPC(oauthSession.sessionId);
      setOauthSession(next);
    } finally {
      setOauthBusy(false);
    }
  };

  const handlePasteFromClipboard = async () => {
    setError(null);
    setInfoNotice(null);
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (!text) {
        setError(isZh ? '剪贴板为空' : 'Clipboard is empty');
        return;
      }
      apiKeyState.setApiKey(text);
      setInfoNotice(isZh ? '已从剪贴板填入密钥' : 'API key pasted from clipboard');
    } catch {
      setError(isZh ? '无法读取剪贴板，请直接粘贴' : 'Unable to read clipboard');
    }
  };

  const handleFetchModels = async () => {
    setFetchingModels(true);
    setError(null);
    setInfoNotice(null);
    try {
      const result = await fetchProviderModelsIPC({
        provider_id: existingProvider?.id,
        protocol: preset.protocol,
        base_url: baseUrl.trim() || preset.baseUrl,
        api_key: apiKeyState.apiKey || apiKeyState.maskedApiKey,
        auth_style: preset.authStyle === 'oauth' ? 'auth_token' : preset.authStyle,
      });
      const ids = (result.models ?? []).map((m) => m.id).filter(Boolean);
      if (ids.length === 0) {
        setInfoNotice(isZh ? '服务端未返回模型列表' : 'No models returned by endpoint');
      } else {
        setFetchedModels(ids);
        setInfoNotice(isZh ? `已拉取 ${ids.length} 个模型` : `Fetched ${ids.length} models`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : (isZh ? '拉取模型列表失败' : 'Failed to fetch models'));
    } finally {
      setFetchingModels(false);
    }
  };

  const handleConnect = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (needsApiKey && !isUpdate && apiKeyState.keyState !== 'replaced') {
      setError(t('provider.apiKeyRequired'));
      return;
    }

    const apiKeyArg =
      apiKeyState.keyState === 'replaced'
        ? apiKeyState.apiKey
        : apiKeyState.keyState === 'cleared'
          ? ''
          : undefined;

    const options: Record<string, unknown> = {};
    if (defaultModelIds.length > 0) {
      options.enabled_models = defaultModelIds;
      options.defaultModel = firstModel;
    }

    try {
      await save(
        {
          name: customName.trim() || preset.name,
          provider_type: preset.provider_type,
          protocol: preset.protocol,
          base_url: baseUrl.trim() || preset.baseUrl,
          api_key: apiKeyArg,
          extra_env:
            existingProvider?.extraEnv &&
            existingProvider.extraEnv !== '{}'
              ? existingProvider.extraEnv
              : JSON.stringify(preset.defaultEnvOverrides || {}),
          enabled_models: defaultModelIds,
          options,
          options_json:
            Object.keys(options).length > 0
              ? JSON.stringify(options)
              : undefined,
          preset_id: preset.key,
          existing_provider_dto: existingProvider
            ? {
                headers: existingProvider.headers,
                extraEnv: existingProvider.extraEnv,
                notes: existingProvider.notes,
              }
            : undefined,
        },
        existingProvider?.id ?? null,
      );
      onConnected();
    } catch (err) {
      const e2 = err as { code?: string; message?: string };
      if (e2?.code === 'masked_key') {
        setError(t('provider.maskedKeyRejected'));
      } else {
        setError(e2?.message ?? t('provider.saveFailed'));
      }
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    setError(null);
    try {
      const data = await testProviderIPC({
        provider_type: preset.provider_type,
        base_url: baseUrl.trim() || preset.baseUrl,
        api_key: apiKeyState.apiKey || apiKeyState.maskedApiKey,
        auth_style: preset.authStyle === 'oauth' ? 'auth_token' : preset.authStyle,
        model: firstModel,
      });
      if (data.success) {
        setTestResult({
          success: true,
          message: data.message || t('provider.connectionSuccess'),
        });
      } else {
        setTestResult({
          success: false,
          error: data.error?.message || t('provider.connectionFailed'),
          suggestion: data.error?.suggestion,
        });
      }
    } catch {
      setTestResult({ success: false, error: t('provider.cannotConnect') });
    } finally {
      setTesting(false);
    }
  };

  const visibleModels = defaultModelIds.slice(0, MAX_MODEL_CHIPS);
  const hiddenCount = defaultModelIds.length - visibleModels.length;

  return (
    <div data-testid="provider-quick-connect" className="space-y-4 max-w-3xl">
      {/* ── Preset Bar (VoxDesk style, Duya primitives) ── */}
      <div className="flex flex-wrap items-center gap-3 rounded-2xl border border-border/50 bg-surface/40 px-4 py-3">
        <Button
          variant="ghost"
          size="sm"
          onClick={onBack}
          data-testid="provider-quick-connect-back"
          className="shrink-0"
        >
          <ArrowLeftIcon size={16} />
          <span className="hidden sm:inline">{t('common.back')}</span>
        </Button>

        <div
          className="shrink-0 w-9 h-9 rounded-lg bg-muted flex items-center justify-center"
          style={preset.iconColor ? { color: preset.iconColor } : undefined}
        >
          <PresetIcon iconKey={preset.iconKey} size={20} />
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h1 className="text-base font-semibold text-foreground truncate">
              {preset.name}
            </h1>
            {isUpdate && (
              <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded-md font-semibold bg-green-500/15 text-green-700 dark:text-green-300 shrink-0">
                <CheckCircleIcon size={10} fill="currentColor" />
                {t('provider.configured')}
              </span>
            )}
          </div>
          {domain && (
            <p className="text-xs text-muted-foreground truncate">{domain}</p>
          )}
        </div>

        {/* Region switcher when vendor has CN & Intl endpoints */}
        {regionVersions.length > 1 && onSelectPreset && (
          <SettingsSegmented
            value={preset.key}
            onValueChange={(nextId) => {
              const next = getPreset(nextId);
              if (next) onSelectPreset(next);
            }}
            options={regionVersions.map((v) => ({
              value: v.id,
              label:
                v.region === 'cn'
                  ? isZh ? '国内' : 'CN'
                  : v.region === 'intl'
                    ? isZh ? '国际' : 'Intl'
                    : v.name,
            }))}
          />
        )}

        {preset.meta?.apiKeyUrl && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => openExternal(preset.meta!.apiKeyUrl!)}
            className="text-xs text-accent shrink-0"
          >
            {isZh ? '获取密钥' : 'Get Key'}
            <ArrowUpRightIcon size={13} />
          </Button>
        )}

        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={onBack}
          className="shrink-0"
        >
          {isZh ? '更换' : 'Change'}
        </Button>
      </div>

      {/* ── Third-Party OAuth Login Card (OpenAI Codex / OpenRouter) ── */}
      {supportsOAuth && (
        <div
          data-testid="provider-oauth-card"
          className="rounded-2xl border border-border/50 bg-surface/40 p-4 space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <KeyIcon size={16} className="text-accent" />
              <span className="text-sm font-medium text-foreground">
                {preset.oauthProviderId === 'openai-codex'
                  ? isZh ? 'ChatGPT Plus / Pro 授权登录' : 'Sign in with ChatGPT (Codex)'
                  : isZh ? 'OpenRouter 一键登录授权' : 'Sign in with OpenRouter'}
              </span>
            </div>

            {preset.oauthProviderId === 'openai-codex' && (
              <SettingsSegmented
                value={oauthMethod}
                onValueChange={(v) => setOauthMethod(v as 'browser' | 'device_code')}
                disabled={oauthBusy}
                options={[
                  { value: 'browser', label: isZh ? '浏览器授权' : 'Browser' },
                  { value: 'device_code', label: isZh ? '设备码' : 'Device Code' },
                ]}
              />
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={oauthBusy}
              data-testid="provider-oauth-start-btn"
              onClick={() => void handleStartOAuth()}
            >
              {oauthBusy ? (
                <>
                  <SpinnerGapIcon size={14} className="animate-spin" />
                  {isZh ? '等待授权…' : 'Waiting for sign-in…'}
                </>
              ) : (
                <>
                  <KeyIcon size={14} />
                  {preset.oauthProviderId === 'openai-codex'
                    ? isZh ? '登录 Codex 并注入模型' : 'Sign in to Codex'
                    : isZh ? '登录 OpenRouter 获取密钥' : 'Sign in with OpenRouter'}
                </>
              )}
            </Button>

            {oauthSession?.state === 'pending' && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => void handleCancelOAuth()}
              >
                {t('common.cancel')}
              </Button>
            )}

            {oauthSession?.state === 'completed' && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={onConnected}
              >
                {isZh ? '完成并返回' : 'Done'}
              </Button>
            )}
          </div>

          {/* Pending state details: Device Code or Authorize URL + Manual Paste */}
          {oauthSession?.state === 'pending' && (
            <div className="rounded-xl border border-border/50 bg-muted/30 p-3 space-y-2.5 text-xs">
              {oauthSession.userCode && (
                <div className="flex items-center justify-between gap-2 rounded-lg bg-surface px-3 py-2 border border-border/50">
                  <div>
                    <div className="text-muted-foreground">{isZh ? '设备码' : 'Device Code'}</div>
                    <div className="text-base font-mono font-semibold tracking-wider text-foreground">
                      {oauthSession.userCode}
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => void navigator.clipboard?.writeText(oauthSession.userCode!)}
                  >
                    <CopyIcon size={13} />
                    {isZh ? '复制' : 'Copy'}
                  </Button>
                </div>
              )}

              {oauthSession.authorizeUrl && (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => openExternal(oauthSession.authorizeUrl!)}
                    className="text-accent hover:underline truncate text-left flex-1"
                  >
                    {oauthSession.authorizeUrl}
                  </button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => openExternal(oauthSession.authorizeUrl!)}
                  >
                    <ArrowUpRightIcon size={13} />
                  </Button>
                </div>
              )}

              {oauthSession.method === 'browser' && (
                <div className="flex items-center gap-2 pt-1">
                  <Input
                    value={manualOAuthInput}
                    onChange={(e) => setManualOAuthInput(e.target.value)}
                    placeholder={
                      isZh
                        ? '若未自动回跳，可粘贴浏览器跳转后的完整地址或授权码'
                        : 'Paste redirect URL or authorization code if browser did not return'
                    }
                    className="h-8 text-xs"
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={submittingCode || !manualOAuthInput.trim()}
                    onClick={() => void handleSubmitManualOAuth()}
                  >
                    {isZh ? '提交' : 'Submit'}
                  </Button>
                </div>
              )}
            </div>
          )}

          {oauthSession?.state === 'completed' && (
            <div className="flex items-center gap-2 text-xs text-green-700 dark:text-green-300 bg-green-500/10 rounded-lg px-3 py-2">
              <CheckCircleIcon size={14} fill="currentColor" />
              <span>
                {oauthSession.message ??
                  (isZh
                    ? `已连接，注入 ${oauthSession.injectedModels?.length ?? 0} 个模型`
                    : `Connected with ${oauthSession.injectedModels?.length ?? 0} models`)}
              </span>
            </div>
          )}

          {oauthSession?.state === 'failed' && (
            <div className="flex items-center gap-2 text-xs text-destructive bg-destructive/10 rounded-lg px-3 py-2">
              <XCircleIcon size={14} />
              <span>{oauthSession.error || (isZh ? '登录失败' : 'Sign-in failed')}</span>
            </div>
          )}
        </div>
      )}

      {/* ── API Key / Local Endpoint Form (hidden for OAuth-only Codex) ── */}
      {!isOAuthOnly && (
        <form onSubmit={handleConnect} className="space-y-4">
          <div className="rounded-2xl border border-border/50 bg-surface/40 p-4 space-y-2">
            {preset.fields.includes('name') && (
              <SettingsInput
                label={isZh ? '显示名称' : 'Name'}
                value={customName}
                onChange={setCustomName}
                placeholder={preset.name}
              />
            )}

            {needsApiKey && (
              <div className="space-y-1.5">
                <SettingsInput
                  label={preset.authStyle === 'auth_token' ? 'Auth Token' : 'API Key'}
                  value={apiKeyDisplay}
                  onChange={(val) => {
                    apiKeyState.setApiKey(val);
                    setError(null);
                  }}
                  type="password"
                  placeholder={isUpdate ? (isZh ? '已保存，留空表示不修改' : 'Saved; leave blank to keep') : 'sk-...'}
                />
                <div className="flex justify-end">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => void handlePasteFromClipboard()}
                    className="h-7 text-xs text-muted-foreground hover:text-foreground"
                  >
                    <CopyIcon size={12} />
                    {isZh ? '从剪贴板读取' : 'Paste from Clipboard'}
                  </Button>
                </div>
              </div>
            )}

            {needsBaseUrl && (
              <SettingsInput
                label="Base URL"
                value={baseUrl}
                onChange={(val) => {
                  setBaseUrl(val);
                  setError(null);
                }}
                placeholder={preset.baseUrl || 'https://api.example.com/v1'}
              />
            )}
          </div>

          {/* ── Models Preview + Live Fetch ── */}
          <div className="rounded-2xl border border-border/50 bg-surface/40 p-4 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">
                {defaultModelIds.length > 0
                  ? isZh
                    ? `模型列表 (${defaultModelIds.length})`
                    : `Models (${defaultModelIds.length})`
                  : isZh
                    ? '模型列表'
                    : 'Models'}
              </span>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={fetchingModels || !(baseUrl.trim() || preset.baseUrl)}
                onClick={() => void handleFetchModels()}
                className="h-7 text-xs"
              >
                <ArrowClockwiseIcon
                  size={12}
                  className={cn(fetchingModels && 'animate-spin')}
                />
                {fetchingModels
                  ? isZh ? '获取中…' : 'Fetching…'
                  : isZh ? '获取模型' : 'Fetch Models'}
              </Button>
            </div>

            {visibleModels.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {visibleModels.map((id) => (
                  <span
                    key={id}
                    data-testid={`provider-quick-connect-model-${id}`}
                    className="text-xs font-mono px-2 py-0.5 rounded-md bg-muted text-foreground/90"
                  >
                    {id}
                  </span>
                ))}
                {hiddenCount > 0 && (
                  <span className="text-xs px-2 py-0.5 rounded-md bg-muted/60 text-muted-foreground">
                    +{hiddenCount}
                  </span>
                )}
              </div>
            )}
          </div>

          {infoNotice && (
            <div className="text-xs text-muted-foreground bg-muted/40 rounded-xl px-3.5 py-2">
              {infoNotice}
            </div>
          )}

          {error && (
            <div
              data-testid="provider-quick-connect-error"
              className="flex items-center gap-2 text-xs text-destructive bg-destructive/10 rounded-xl px-3.5 py-2.5"
            >
              <XCircleIcon size={14} className="shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {testResult && (
            <div
              className={cn(
                'flex items-start gap-2 text-xs rounded-xl px-3.5 py-2.5',
                testResult.success
                  ? 'bg-green-500/10 text-green-700 dark:text-green-300'
                  : 'bg-destructive/10 text-destructive',
              )}
            >
              {testResult.success ? (
                <CheckCircleIcon size={14} fill="currentColor" className="shrink-0 mt-0.5" />
              ) : (
                <XCircleIcon size={14} className="shrink-0 mt-0.5" />
              )}
              <div className="space-y-0.5">
                <div>{testResult.success ? testResult.message : testResult.error}</div>
                {testResult.suggestion && (
                  <div className="opacity-80">{testResult.suggestion}</div>
                )}
              </div>
            </div>
          )}

          {/* ── Action Footer ── */}
          <div className="flex items-center justify-between gap-2 pt-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onAdvanced}
              className="text-muted-foreground hover:text-foreground"
            >
              {t('provider.quickConnect.advanced')}
            </Button>

            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={testing || saving}
                onClick={() => void handleTest()}
              >
                {testing ? (
                  <>
                    <CircleNotchIcon size={14} className="animate-spin" />
                    {isZh ? '测试中…' : 'Testing…'}
                  </>
                ) : (
                  t('provider.testConnection')
                )}
              </Button>
              <Button
                type="submit"
                size="sm"
                data-testid="provider-quick-connect-submit"
                disabled={saving || testing}
              >
                {saving ? (
                  <>
                    <SpinnerGapIcon size={14} className="animate-spin" />
                    {t('common.saving')}
                  </>
                ) : isUpdate ? (
                  t('common.save')
                ) : (
                  (isZh ? '保存并连接' : 'Connect')
                )}
              </Button>
            </div>
          </div>
        </form>
      )}

      {/* OAuth-only preset models preview */}
      {isOAuthOnly && visibleModels.length > 0 && (
        <div className="rounded-2xl border border-border/50 bg-surface/40 p-4 space-y-2">
          <div className="text-xs font-medium text-muted-foreground">
            {isZh ? `登录后将注入以下模型 (${defaultModelIds.length})` : `Models injected after sign-in (${defaultModelIds.length})`}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {visibleModels.map((id) => (
              <span
                key={id}
                className="text-xs font-mono px-2 py-0.5 rounded-md bg-muted text-foreground/90"
              >
                {id}
              </span>
            ))}
            {hiddenCount > 0 && (
              <span className="text-xs px-2 py-0.5 rounded-md bg-muted/60 text-muted-foreground">
                +{hiddenCount}
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
