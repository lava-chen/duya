import { expect, test } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { startLoopbackAnthropic } from '../turn/loopback-anthropic';
import { launchDuya, closeDuya, invokeApi, userDataRootFor } from '../helpers';

const SCREENSHOT_DIR = process.env.DUYA_E2E_SCREENSHOT_DIR ?? '';

async function maybeShot(page: import('@playwright/test').Page, name: string): Promise<void> {
  if (!SCREENSHOT_DIR) return;
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: join(SCREENSHOT_DIR, name), fullPage: false });
}

test('personal bot companion UI and project coordinator workspace work end-to-end', async () => {
  const namespace = `bot-coord-ui-${Date.now()}`;
  const workspace = join(userDataRootFor(namespace), 'demo-project');
  mkdirSync(workspace, { recursive: true });

  const provider = await startLoopbackAnthropic({
    text: 'All set. I reviewed the workspace and updated the notes.',
    model: 'claude-bot-coord-test',
  });
  const app = await launchDuya({ namespace, previewMode: true });

  try {
    await app.page.setViewportSize({ width: 1360, height: 840 });
    await invokeApi(app.page, 'provider.upsert', {
      id: 'bot-coord-test',
      name: 'Bot Coordinator Test',
      providerType: 'anthropic',
      baseUrl: provider.baseUrl,
      apiKey: 'loopback-test-key',
      options: {
        defaultModel: 'claude-bot-coord-test',
        enabled_models: ['claude-bot-coord-test'],
      },
    });
    await invokeApi(app.page, 'provider.activate', 'bot-coord-test');

    const project = await invokeApi<{ success: boolean; projectId: string }>(
      app.page,
      'projects.register',
      { name: 'Coordinator Demo', paths: [{ path: workspace }] },
    );
    expect(project.success).toBe(true);
    await invokeApi(app.page, 'thread.create', {
      id: 'coord-smoke-thread',
      title: 'Initial thread',
      working_directory: workspace,
      project_name: 'Coordinator Demo',
    });

    // Clear cached empty thread snapshot from initial boot without overriding
    // projectGroupBy — verifies fresh default grouping exposes ProjectGroupItem.
    await app.page.evaluate(() => {
      localStorage.removeItem('duya-conversations');
      localStorage.setItem('duya-onboarding-completed', 'true');
    });
    await app.page.reload({ waitUntil: 'domcontentloaded' });

    const sidebar = app.page.locator('aside.app-sidebar');
    const projectRow = sidebar
      .locator('.project-group-header')
      .filter({ hasText: 'Coordinator Demo' })
      .first();
    await expect(projectRow).toBeVisible({ timeout: 30_000 });

    // 1. Open Project Coordinator workspace (single header + 3-tab Work Panel, no bot companion panel)
    await projectRow.click();
    const workspaceView = app.page.getByTestId('project-workspace-view');
    await expect(workspaceView).toBeVisible({ timeout: 30_000 });
    await expect(app.page.getByTestId('bot-companion-panel')).toHaveCount(0);
    await expect(workspaceView.locator('.bot-chat-header')).toHaveCount(0);
    await expect(projectRow).toHaveClass(/active/);

    // Verify 3-tab ProjectWorkPanel switches cleanly.
    const panelTabs = workspaceView.getByRole('tab');
    await expect(panelTabs).toHaveCount(3);
    await panelTabs.nth(1).click();
    await expect(panelTabs.nth(1)).toHaveAttribute('aria-selected', 'true');
    await panelTabs.nth(2).click();
    await expect(panelTabs.nth(2)).toHaveAttribute('aria-selected', 'true');
    await panelTabs.nth(0).click();

    // Send a Coordinator prompt and confirm `project` tool is wired + reply renders.
    const chatBox = workspaceView.locator('.bot-chat-view').getByRole('textbox');
    await chatBox.fill('Summarize current milestones');
    await workspaceView.locator('.bot-chat-view').getByRole('button', { name: /Send|发送/ }).click();
    await expect
      .poll(() => provider.requests.some((r) => r.toolNames.includes('project')), { timeout: 60_000 })
      .toBe(true);
    await expect(
      workspaceView.locator('.bot-chat-view').getByText('All set. I reviewed the workspace and updated the notes.'),
    ).toBeVisible({ timeout: 30_000 });
    await app.page.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'light');
    });
    await app.page.waitForTimeout(250);
    await maybeShot(app.page, 'coordinator-light.png');

    // 2. Open Personal Bot — verifies Muse-inspired chat + right companion inspector panel
    const personalBotBtn = sidebar.getByRole('button', { name: /Personal Bot|个人 Bot/ });
    await personalBotBtn.click();
    await expect(personalBotBtn).toHaveClass(/active/);
    await expect(workspaceView).toHaveCount(0);

    const companion = app.page.getByTestId('bot-companion-panel');
    await expect(companion).toBeVisible({ timeout: 15_000 });
    const companionTabs = companion.getByRole('tab');
    await expect(companionTabs).toHaveCount(3);

    const botChat = app.page.locator('.bot-chat-view');
    await botChat.getByRole('textbox').fill('Help me draft a quick follow-up note');
    await botChat.getByRole('button', { name: /Send|发送/ }).click();
    await expect
      .poll(
        () =>
          provider.requests.some((request) =>
            JSON.stringify(request.messages ?? []).includes('Help me draft a quick follow-up note'),
          ),
        { timeout: 30_000 },
      )
      .toBe(true);
    await expect(botChat.getByText('Help me draft a quick follow-up note')).toBeVisible({ timeout: 30_000 });
    await expect(botChat.getByRole('button', { name: /Stop|停止/ })).toHaveCount(0, { timeout: 30_000 });
    await app.page.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'light');
    });
    await app.page.waitForTimeout(250);
    await maybeShot(app.page, 'bot-light.png');

    // Test Companion Panel tab switching + collapse/reopen
    await companionTabs.nth(1).click();
    await expect(companionTabs.nth(1)).toHaveAttribute('aria-selected', 'true');
    await companionTabs.nth(2).click();
    await expect(companionTabs.nth(2)).toHaveAttribute('aria-selected', 'true');
    await companionTabs.nth(0).click();

    await companion.locator('.bot-companion-panel__close').click();
    await expect(companion).toHaveCount(0);

    // Re-open companion panel via header toggle
    await app.page.locator('.bot-chat-header__actions button[aria-pressed="false"]').click();
    await expect(companion).toBeVisible();

    // Verify Dark theme rendering cleanly
    await app.page.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'dark');
    });
    await app.page.waitForTimeout(250);
    await maybeShot(app.page, 'bot-dark.png');

    await projectRow.click();
    await expect(workspaceView).toBeVisible();
    await app.page.waitForTimeout(250);
    await maybeShot(app.page, 'coordinator-dark.png');
  } finally {
    await closeDuya(app.app);
    await provider.close();
  }
});
