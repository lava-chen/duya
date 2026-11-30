"use client";

import { useConversationStore } from "@/stores/conversation-store";
import { useTranslation } from "@/hooks/useTranslation";
import {
  GeneralSection,
  AppearanceSection,
  ProvidersSection,
  BrowserExtensionSection,
  SecuritySection,
  AgentsSection,
  SupportSection,
  MemorySection,
  HooksSection,
  VoiceSection,
  PerformanceSection,
  DataControlsSection,
  WorktreesSection,
  WakeAgentSection,
} from "@/components/settings";
import { SettingsPageHeader } from "@/components/settings/ui";
import { UsageDashboard } from "@/components/usage";
import { ProviderPickerView } from "@/components/providers/ProviderPickerView";
import { ProviderEditView } from "@/components/providers/ProviderEditView";

const TAB_TITLE_KEYS: Record<string, string> = {
  general: "settings.tabs.general",
  appearance: "settings.tabs.appearance",
  security: "settings.tabs.security",
  agents: "settings.tabs.agents",
  memory: "settings.tabs.memory",
  hooks: "settings.tabs.hooks",
  browser: "settings.tabs.browser",
  usage: "settings.tabs.usage",
  data: "settings.tabs.data",
  performance: "settings.tabs.performance",
  support: "settings.tabs.support",
  worktrees: "settings.tabs.worktrees",
  voice: "settings.tabs.voice",
  wake: "settings.tabs.wake",
};

export function SettingsView() {
  const { settingsTab } = useConversationStore();
  const { t } = useTranslation();

  // `extensions` is persisted UI state but was promoted to a top-level view
  // (rendered by App.tsx, not here). A session restored with the old value
  // would fall through every branch below and show an empty pane.
  const tab = settingsTab === "extensions" || settingsTab === "channels" ? "general" : settingsTab;
  const pageTitleKey = TAB_TITLE_KEYS[tab];

  return (
    <div className="settings-page-content">
      <div className="settings-content">
        {pageTitleKey && (
          <SettingsPageHeader title={t(pageTitleKey as never)} />
        )}
        {tab === "general" && <GeneralSection />}
        {tab === "appearance" && <AppearanceSection />}
        {tab === "providers" && <ProvidersSection />}
        {/* Plan 205: inline sub-views for adding / editing a provider. */}
        {tab === "provider-picker" && <ProviderPickerView />}
        {tab === "provider-edit" && <ProviderEditView />}
        {tab === "browser" && <BrowserExtensionSection />}
        {tab === "security" && <SecuritySection />}
        {tab === "usage" && <UsageDashboard />}
        {tab === "data" && <DataControlsSection />}
        {tab === "agents" && <AgentsSection />}
        {tab === "support" && <SupportSection />}
        {tab === "memory" && <MemorySection />}
        {tab === "hooks" && <HooksSection />}
        {tab === "voice" && <VoiceSection />}
        {tab === "performance" && <PerformanceSection />}
        {tab === "worktrees" && <WorktreesSection />}
        {tab === "wake" && <WakeAgentSection />}
      </div>
    </div>
  );
}
