/** Open the installed or marketplace tab of the Apps page. */

import type { CommandExecutorFn } from './registry';
import type { CommandResult } from '../types';
import { useConversationStore } from '@/stores/conversation-store';
import { peekUiServices } from '@/services';

/** Uniform guard for the paths that need the live composer. */
function bridgeMissing(name: string): CommandResult {
  return { type: 'error', message: `/${name}: app bridge unavailable` };
}

export const EXTENSION_EXECUTORS: Record<string, CommandExecutorFn> = {
  /**
   * `/apps` → the installed app connections (slack / google / microsoft365 /
   * wecom / qq-mail / remote-mcp).
   *
   * Not the plugin mini-apps: those are the UI surfaces a plugin declares
   * (`components/plugin-apps/`). "Apps" here means the connectors the user
   * connects their accounts to.
   */
  apps: (ctx) => {
    const app = ctx.app;
    if (!app) return bridgeMissing('apps');
    if (peekUiServices()?.capabilities.extensions === false) {
      return { type: 'error', message: '当前平台不支持应用连接器。' };
    }
    useConversationStore.getState().setCurrentView('apps');
    return { type: 'dismiss' };
  },

  /** `/plugin` → the plugin marketplace (install / update plugins). */
  plugin: (ctx) => {
    const app = ctx.app;
    if (!app) return bridgeMissing('plugin');
    if (peekUiServices()?.capabilities.extensions === false) {
      return { type: 'error', message: '当前平台不支持插件市场。' };
    }
    useConversationStore.getState().setCurrentView('extensions');
    app.toast('已打开插件市场', 'info');
    return { type: 'dismiss' };
  },
};
