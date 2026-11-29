import { expect, test } from '@playwright/test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { closeDuya, invokeApi, launchDuya, showWorkTab } from '../helpers';

test('composer connects plugin and standalone MCP controls to their real registries', async ({}, testInfo) => {
  const namespace = `composer-context-${process.pid}-${Date.now()}`;
  const fixture = testInfo.outputPath('plugin');
  fs.mkdirSync(fixture, { recursive: true });
  fs.writeFileSync(path.join(fixture, 'plugin.json'), JSON.stringify({
    schemaVersion: 'duya.plugin.v2', id: 'com.duya.composer-fixture', name: 'Composer fixture', version: '1.0.0',
    description: 'Test fixture', author: { name: 'Fixture' }, capabilities: {}, permissions: [], engines: { duya: '>=0.1.0' },
  }));
  const { app, page } = await launchDuya({ namespace, previewMode: true });
  try {
    const installed = await invokeApi<{ success: boolean }>(page, 'plugin.installLocal', { pluginPath: fixture, scope: 'user' });
    expect(installed.success).toBe(true);
    const configured = await invokeApi<{ success: boolean }>(page, 'settings.setMcpServers', [{ name: 'composer-local', command: process.execPath, args: ['-e', 'process.exit(0)'], env: {}, enabled: false }]);
    expect(configured.success).toBe(true);
    await showWorkTab(page);
    await page.locator('.sidebar-new-chat-btn').click();
    await page.getByRole('button', { name: /New No-Project Chat|新建无项目会话/ }).click();
    const plus = page.locator('[data-plus-trigger]').last();
    await expect(plus).toBeVisible();
    await plus.click();
    await page.getByText('Plugin & MCP', { exact: true }).click();
    await expect(page.getByText('Composer fixture', { exact: true })).toBeVisible();
    const pluginSwitch = page.getByRole('switch', { name: 'Composer fixture enabled' });
    await expect(pluginSwitch).toHaveAttribute('aria-checked', 'true');
    await pluginSwitch.click();
    await expect(pluginSwitch).toHaveAttribute('aria-checked', 'false');
    const registry = await invokeApi<{ data: Array<{ id: string; enabled: boolean }> }>(page, 'plugin.registry.list');
    expect(registry.data).toContainEqual(expect.objectContaining({ id: 'com.duya.composer-fixture', enabled: false }));
    await pluginSwitch.click();
    await expect(pluginSwitch).toHaveAttribute('aria-checked', 'true');
    await page.getByText('Composer fixture', { exact: true }).click();
    await expect(page.locator('[data-plugin-mention="com.duya.composer-fixture"]')).toBeVisible();
    await plus.click();
    await page.getByText('Plugin & MCP', { exact: true }).click();
    const mcpSwitch = page.getByRole('switch', { name: 'composer-local enabled' });
    await expect(mcpSwitch).toHaveAttribute('aria-checked', 'false');
    await mcpSwitch.click();
    await expect(mcpSwitch).toHaveAttribute('aria-checked', 'true');
    const servers = await invokeApi<{ data: Array<{ name: string; enabled: boolean }> }>(page, 'settings.getMcpServers');
    expect(servers.data).toContainEqual(expect.objectContaining({ name: 'composer-local', enabled: true }));
  } finally {
    await closeDuya(app);
  }
});
