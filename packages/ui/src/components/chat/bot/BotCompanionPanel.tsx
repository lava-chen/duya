"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  BellIcon,
  BrainIcon,
  CheckCircleIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  FileTextIcon,
  ListBulletsIcon,
  PencilSimpleIcon,
  PlugIcon,
  XIcon,
} from "@/components/icons";
import { BotCharacterAvatar } from "@/components/layout/sidebar/BotCharacterAvatar";
import { useTranslation } from "@/hooks/useTranslation";
import { listAutomationCronsIPC, runAutomationCronIPC } from "@/lib/automation-ipc";
import {
  listBotChannelManifests,
  listBotChannels,
  type BotChannelConnection,
  type BotChannelManifest,
} from "@/lib/bot-channels-ipc";
import { listMemoryIPC } from "@/lib/ipc-client";
import { describeScheduleDraft, scheduleToDraft } from "@/components/automation/cron-schedule";
import type { AutomationCron } from "@/types/automation";
import type { MemoryEntry } from "@/types";
import type { BotDelivery } from "@duya/agent-protocol/bot-delivery-api";
import type { TranslationKey } from "@/i18n";

export interface BotCompanionContactSummary {
  avatarColor?: string;
  model?: string;
  reasoning?: string;
}

export interface BotCompanionPanelProps {
  agentId: string;
  botName: string;
  contact: BotCompanionContactSummary | null;
  busy: boolean;
  /** Incrementing signal (e.g. message count) to refresh deliveries/memories after turns. */
  refreshSignal: number;
  onClose: () => void;
  onOpenSettings: () => void;
}

type CompanionTab = "activity" | "channels" | "memory";

interface TimelineEntry {
  id: string;
  kind: "task" | "memory" | "channel";
  title: string;
  summary: string;
  timestamp: number;
}

const MAX_PREVIEW_CRONS = 3;
const MAX_TIMELINE_ENTRIES = 24;

function formatTimeHM(timestamp: number): string {
  try {
    return new Intl.DateTimeFormat(undefined, {
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(timestamp));
  } catch {
    return "";
  }
}

function dayGroupLabel(timestamp: number, t: (key: TranslationKey) => string): string {
  const date = new Date(timestamp);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfDay = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const diffDays = Math.round((startOfToday - startOfDay) / 86_400_000);
  if (diffDays === 0) return t("bot.chat.today");
  if (diffDays === 1) return t("bot.chat.yesterday");
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(date);
}

function firstLine(text: string, maxLen = 72): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function describeCronSchedule(cron: AutomationCron): string {
  const parts: string[] = [];
  if (cron.schedule) {
    parts.push(describeScheduleDraft(scheduleToDraft(cron)));
  }
  if (cron.nextRunAt) {
    try {
      parts.push(
        new Intl.DateTimeFormat(undefined, {
          month: "short",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
        }).format(new Date(cron.nextRunAt)),
      );
    } catch {
      // Ignore formatting failures on unexpected timestamps.
    }
  }
  return parts.join(" · ") || "—";
}

function memoryTitleFromKey(key: string): string {
  const stripped = key.replace(/^(preference|fact|reference|procedure|person|area):\s*/i, "");
  return stripped || key;
}

export function BotCompanionPanel({
  agentId,
  botName,
  contact,
  busy,
  refreshSignal,
  onClose,
  onOpenSettings,
}: BotCompanionPanelProps) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<CompanionTab>("activity");
  const [scheduledOpen, setScheduledOpen] = useState(true);
  const [showAllCrons, setShowAllCrons] = useState(false);
  const [collapsedDays, setCollapsedDays] = useState<Record<string, boolean>>({});
  const [crons, setCrons] = useState<AutomationCron[]>([]);
  const [runningCronId, setRunningCronId] = useState<string | null>(null);
  const [channels, setChannels] = useState<BotChannelConnection[]>([]);
  const [manifests, setManifests] = useState<BotChannelManifest[]>([]);
  const [deliveries, setDeliveries] = useState<readonly BotDelivery[]>([]);
  const [memories, setMemories] = useState<MemoryEntry[]>([]);

  const loadCompanionData = useCallback(async () => {
    const api = typeof window !== "undefined" ? window.electronAPI : undefined;
    if (!api) return;

    const tasks: Array<Promise<void>> = [];

    tasks.push(
      listAutomationCronsIPC()
        .then((all) => {
          setCrons(
            all
              .filter((c) => c.agent === agentId)
              .sort((a, b) => (a.nextRunAt ?? Number.MAX_SAFE_INTEGER) - (b.nextRunAt ?? Number.MAX_SAFE_INTEGER)),
          );
        })
        .catch(() => {
          setCrons([]);
        }),
    );

    if (api.botChannels) {
      tasks.push(
        Promise.all([listBotChannels(agentId), listBotChannelManifests()])
          .then(([bound, available]) => {
            setChannels(bound);
            setManifests(available);
          })
          .catch(() => {
            setChannels([]);
          }),
      );
    }

    if (api.botTurn?.listDeliveries) {
      tasks.push(
        api.botTurn
          .listDeliveries({ botId: agentId })
          .then((rows) => {
            setDeliveries(Array.isArray(rows) ? rows.slice(-12) : []);
          })
          .catch(() => {
            setDeliveries([]);
          }),
      );
    }

    tasks.push(
      listMemoryIPC()
        .then((res) => {
          const rows = Array.isArray(res?.entries) ? res.entries : [];
          setMemories(
            [...rows]
              .sort((a, b) => (b.updated_at ?? b.created_at ?? 0) - (a.updated_at ?? a.created_at ?? 0))
              .slice(0, 20),
          );
        })
        .catch(() => {
          setMemories([]);
        }),
    );

    await Promise.all(tasks);
  }, [agentId]);

  useEffect(() => {
    void loadCompanionData();
  }, [loadCompanionData, refreshSignal]);

  const handleRunCronNow = useCallback(
    async (cronId: string) => {
      setRunningCronId(cronId);
      try {
        await runAutomationCronIPC(cronId);
        await loadCompanionData();
      } catch {
        // Error surfaces through automation IPC / session toast if any.
      } finally {
        setRunningCronId(null);
      }
    },
    [loadCompanionData],
  );

  const timelineGroups = useMemo(() => {
    const items: TimelineEntry[] = [];

    for (const delivery of deliveries) {
      const ts = delivery.createdAtMs ?? Date.now();
      const statusText =
        delivery.status === "delivered"
          ? t("bot.companion.delivered")
          : delivery.status === "blocked" || delivery.status === "unknown"
            ? delivery.reason || t("bot.companion.deliveryFailed")
            : t("bot.companion.deliveryPending");
      items.push({
        id: `delivery:${delivery.id}`,
        kind: "channel",
        title: `${delivery.target.platform} · ${delivery.target.chatId}`,
        summary: firstLine(statusText),
        timestamp: ts,
      });
    }

    for (const cron of crons) {
      if (!cron.lastRunAt) continue;
      items.push({
        id: `cron-run:${cron.id}:${cron.lastRunAt}`,
        kind: "task",
        title: cron.name,
        summary: firstLine(cron.prompt, 72),
        timestamp: cron.lastRunAt,
      });
    }

    for (const mem of memories.slice(0, 12)) {
      items.push({
        id: `mem:${mem.memory_id}`,
        kind: "memory",
        title: firstLine(memoryTitleFromKey(mem.canonical_key), 48),
        summary: firstLine(mem.content, 72),
        timestamp: mem.updated_at ?? mem.created_at ?? Date.now(),
      });
    }

    items.sort((a, b) => b.timestamp - a.timestamp);
    const trimmed = items.slice(0, MAX_TIMELINE_ENTRIES);

    const groups: Array<{ label: string; entries: TimelineEntry[] }> = [];
    for (const entry of trimmed) {
      const label = dayGroupLabel(entry.timestamp, t);
      const current = groups[groups.length - 1];
      if (current && current.label === label) {
        current.entries.push(entry);
      } else {
        groups.push({ label, entries: [entry] });
      }
    }
    return groups;
  }, [crons, deliveries, memories, t]);

  const visibleCrons = showAllCrons ? crons : crons.slice(0, MAX_PREVIEW_CRONS);
  const connectedCount = channels.length;
  const statusLabel = busy
    ? t("bot.companion.working")
    : connectedCount > 0
      ? t("bot.companion.channelsConnected", { count: connectedCount })
      : t("bot.companion.connected");

  const manifestByPlatform = useMemo(() => {
    const map = new Map<string, BotChannelManifest>();
    for (const m of manifests) map.set(m.platform, m);
    return map;
  }, [manifests]);

  return (
    <aside className="bot-companion-panel" data-testid="bot-companion-panel">
      <div className="bot-companion-panel__top">
        <button
          type="button"
          className="bot-companion-panel__close"
          onClick={onClose}
          aria-label={t("bot.companion.togglePanel")}
          title={t("bot.companion.togglePanel")}
        >
          <XIcon size={15} />
        </button>
      </div>

      {/* Centered Hero Identity */}
      <div className="bot-companion-hero">
        <div className="bot-companion-hero__avatar-wrap">
          <BotCharacterAvatar
            name={botName}
            agentId={agentId}
            avatarColor={contact?.avatarColor}
            size={72}
          />
          <button
            type="button"
            className="bot-companion-hero__edit-btn"
            onClick={onOpenSettings}
            aria-label={t("bot.companion.manageSettings")}
            title={t("bot.companion.manageSettings")}
          >
            <PencilSimpleIcon size={12} />
          </button>
        </div>
        <div className="bot-companion-hero__name">{botName}</div>
        <div className="bot-companion-hero__status">
          <span
            className={`bot-companion-hero__dot${busy ? " is-working" : ""}`}
            aria-hidden="true"
          />
          <span>{statusLabel}</span>
        </div>
      </div>

      {/* 3-icon Segmented Pill Tabs */}
      <div className="bot-companion-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "activity"}
          aria-label={t("bot.companion.tabActivity")}
          title={t("bot.companion.tabActivity")}
          className={`bot-companion-tabs__btn${tab === "activity" ? " is-active" : ""}`}
          onClick={() => setTab("activity")}
        >
          <ListBulletsIcon size={15} />
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "channels"}
          aria-label={t("bot.companion.tabChannels")}
          title={t("bot.companion.tabChannels")}
          className={`bot-companion-tabs__btn${tab === "channels" ? " is-active" : ""}`}
          onClick={() => setTab("channels")}
        >
          <CheckCircleIcon size={15} />
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "memory"}
          aria-label={t("bot.companion.tabMemory")}
          title={t("bot.companion.tabMemory")}
          className={`bot-companion-tabs__btn${tab === "memory" ? " is-active" : ""}`}
          onClick={() => setTab("memory")}
        >
          <BrainIcon size={15} />
        </button>
      </div>

      {/* Scrollable Tab Body */}
      <div className="bot-companion-body">
        {tab === "activity" && (
          <>
            {/* Scheduled Tasks Section */}
            <section className="bot-companion-section">
              <button
                type="button"
                className="bot-companion-section__header"
                onClick={() => setScheduledOpen((v) => !v)}
                aria-expanded={scheduledOpen}
              >
                <span className="bot-companion-section__title">
                  {t("bot.companion.scheduledTasks", { count: crons.length })}
                </span>
                {scheduledOpen ? <ChevronDownIcon size={14} /> : <ChevronUpIcon size={14} />}
              </button>

              {scheduledOpen && (
                <div className="bot-companion-list">
                  {visibleCrons.length === 0 ? (
                    <div className="bot-companion-empty">{t("bot.companion.scheduledEmpty")}</div>
                  ) : (
                    visibleCrons.map((cron) => (
                      <div key={cron.id} className="bot-companion-row">
                        <span className="bot-companion-row__icon" aria-hidden="true">
                          <BellIcon size={14} />
                        </span>
                        <div className="bot-companion-row__content">
                          <div className="bot-companion-row__title">
                            {cron.name}
                            {!cron.enabled && (
                              <span className="bot-companion-pill">{t("bot.companion.paused")}</span>
                            )}
                          </div>
                          <div className="bot-companion-row__meta">
                            {describeCronSchedule(cron)}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="bot-companion-row__action"
                          disabled={runningCronId === cron.id}
                          onClick={() => void handleRunCronNow(cron.id)}
                          title={t("bot.companion.runNow")}
                        >
                          {t("bot.companion.runNow")}
                        </button>
                      </div>
                    ))
                  )}

                  {crons.length > MAX_PREVIEW_CRONS ? (
                    <button
                      type="button"
                      className="bot-companion-link-btn"
                      onClick={() => setShowAllCrons((v) => !v)}
                    >
                      {showAllCrons
                        ? t("bot.companion.showLess")
                        : t("bot.companion.viewAllScheduled")}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="bot-companion-link-btn"
                      onClick={onOpenSettings}
                    >
                      {t("bot.companion.manageScheduled")}
                    </button>
                  )}
                </div>
              )}
            </section>

            {/* Day-Grouped Activity Timeline */}
            {timelineGroups.length === 0 ? (
              <div className="bot-companion-empty bot-companion-empty--padded">
                {t("bot.companion.activityEmpty")}
              </div>
            ) : (
              timelineGroups.map((group) => {
                const isCollapsed = Boolean(collapsedDays[group.label]);
                return (
                  <section key={group.label} className="bot-companion-section">
                    <button
                      type="button"
                      className="bot-companion-section__header"
                      onClick={() =>
                        setCollapsedDays((prev) => ({ ...prev, [group.label]: !prev[group.label] }))
                      }
                      aria-expanded={!isCollapsed}
                    >
                      <span className="bot-companion-section__title">{group.label}</span>
                      {isCollapsed ? <ChevronUpIcon size={14} /> : <ChevronDownIcon size={14} />}
                    </button>
                    {!isCollapsed && (
                      <div className="bot-companion-list">
                        {group.entries.map((entry) => (
                          <div key={entry.id} className="bot-companion-row">
                            <span className="bot-companion-row__icon" aria-hidden="true">
                              {entry.kind === "memory" ? (
                                <FileTextIcon size={14} />
                              ) : entry.kind === "channel" ? (
                                <PlugIcon size={14} />
                              ) : (
                                <CheckCircleIcon size={14} />
                              )}
                            </span>
                            <div className="bot-companion-row__content">
                              <div className="bot-companion-row__title">{entry.title}</div>
                              {entry.summary && (
                                <div className="bot-companion-row__summary">{entry.summary}</div>
                              )}
                              <div className="bot-companion-row__meta">
                                {formatTimeHM(entry.timestamp)}
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                );
              })
            )}
          </>
        )}

        {tab === "channels" && (
          <section className="bot-companion-section">
            <div className="bot-companion-list">
              {channels.length === 0 ? (
                <div className="bot-companion-empty">{t("bot.companion.channelsEmpty")}</div>
              ) : (
                channels.map((ch) => {
                  const manifest = manifestByPlatform.get(ch.platform);
                  return (
                    <div key={ch.platform} className="bot-companion-row">
                      <span className="bot-companion-row__icon" aria-hidden="true">
                        <PlugIcon size={14} />
                      </span>
                      <div className="bot-companion-row__content">
                        <div className="bot-companion-row__title">
                          {manifest?.displayName ?? ch.platform}
                        </div>
                        <div className="bot-companion-row__meta">
                          {ch.label || t("bot.companion.connected")}
                        </div>
                      </div>
                      <span className="bot-companion-status-dot" aria-hidden="true" />
                    </div>
                  );
                })
              )}
              <button
                type="button"
                className="bot-companion-link-btn"
                onClick={onOpenSettings}
              >
                {t("bot.companion.manageSettings")}
              </button>
            </div>
          </section>
        )}

        {tab === "memory" && (
          <>
            <section className="bot-companion-section">
              <div className="bot-companion-profile-card">
                <div className="bot-companion-profile-row">
                  <span className="bot-companion-profile-row__label">
                    {t("bot.companion.profileModel")}
                  </span>
                  <span className="bot-companion-profile-row__value">
                    {contact?.model || "Default"}
                  </span>
                </div>
                {contact?.reasoning && (
                  <div className="bot-companion-profile-row">
                    <span className="bot-companion-profile-row__label">
                      {t("bot.companion.profileReasoning")}
                    </span>
                    <span className="bot-companion-profile-row__value">
                      {contact.reasoning}
                    </span>
                  </div>
                )}
              </div>
            </section>

            <section className="bot-companion-section">
              <div className="bot-companion-section__header bot-companion-section__header--static">
                <span className="bot-companion-section__title">
                  {t("bot.companion.memoryCount", { count: memories.length })}
                </span>
              </div>
              <div className="bot-companion-list">
                {memories.length === 0 ? (
                  <div className="bot-companion-empty">{t("bot.companion.memoryEmpty")}</div>
                ) : (
                  memories.map((mem) => (
                    <div key={mem.memory_id} className="bot-companion-row">
                      <span className="bot-companion-row__icon" aria-hidden="true">
                        <FileTextIcon size={14} />
                      </span>
                      <div className="bot-companion-row__content">
                        <div className="bot-companion-row__title">
                          {firstLine(memoryTitleFromKey(mem.canonical_key), 44)}
                        </div>
                        <div className="bot-companion-row__summary">
                          {firstLine(mem.content, 72)}
                        </div>
                      </div>
                    </div>
                  ))
                )}
                <button
                  type="button"
                  className="bot-companion-link-btn"
                  onClick={onOpenSettings}
                >
                  {t("bot.companion.manageSettings")}
                </button>
              </div>
            </section>
          </>
        )}
      </div>
    </aside>
  );
}
