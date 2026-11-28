import { expect, test } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { startLoopbackAnthropic } from '../turn/loopback-anthropic';
import { launchDuya, closeDuya, invokeApi, userDataRootFor } from '../helpers';

test('sidebar opens coordinator and personal bot', async () => {
  const namespace = `coordinator-sidebar-${Date.now()}`;
  const workspace = join(userDataRootFor(namespace), 'project');
  mkdirSync(workspace, { recursive: true });
  const provider = await startLoopbackAnthropic({ text: 'Coordinator ready', model: 'claude-coordinator-test' });
  const app = await launchDuya({ namespace, previewMode: true });
  try {
    await invokeApi(app.page, 'provider.upsert', {
      id:'coordinator-test', name:'Coordinator test', providerType:'anthropic', baseUrl:provider.baseUrl,
      apiKey:'loopback-test-key', options:{defaultModel:'claude-coordinator-test', enabled_models:['claude-coordinator-test']},
    });
    await invokeApi(app.page, 'provider.activate', 'coordinator-test');
    const project = await invokeApi<{ success: boolean; projectId: string }>(app.page, 'projects.register', {name:'Coordinator Demo', paths:[{path:workspace}]});
    expect(project.success).toBe(true);
    await invokeApi(app.page, 'thread.create', {id:'sidebar-demo', title:'Example session', working_directory:workspace, project_name:'Coordinator Demo'});
    await app.page.addInitScript(() => {
      localStorage.setItem('duya-onboarding-completed', 'true');
      localStorage.setItem('duya-conversations', JSON.stringify({state:{currentView:'chat', settingsTab:'general', activeThreadId:null, collapsedProjects:[], expandedThreads:[], projectGroupBy:'byProject', lastSyncAt:0},version:0}));
    });
    await app.page.reload({waitUntil:'domcontentloaded'});
    const sidebar = app.page.locator('aside.app-sidebar');
    await expect(sidebar.getByText('Coordinator Demo',{exact:true})).toBeVisible({timeout:30000});
    const brand = await app.page.locator('.app-rail-brand').boundingBox();
    const search = await sidebar.locator('.sidebar-top-search-btn').boundingBox();
    const create = await sidebar.locator('.sidebar-top-create-btn').boundingBox();
    expect(brand && search && create).toBeTruthy();
    expect(Math.abs((brand!.y + brand!.height / 2) - (search!.y + search!.height / 2))).toBeLessThan(3);
    expect(Math.abs((brand!.y + brand!.height / 2) - (create!.y + create!.height / 2))).toBeLessThan(3);
    await sidebar.locator('.sidebar-top-search-btn').click();
    await expect(app.page.getByRole('dialog', {name:'搜索'})).toBeVisible();
    await app.page.keyboard.press('Escape');
    await sidebar.locator('.sidebar-top-create-btn').click();
    await expect(app.page.getByLabel('Dropdown menu').getByRole('button', {name:'New Project'})).toBeVisible();
    await app.page.keyboard.press('Escape');
    const row = sidebar.locator('.project-group-header').filter({hasText:'Coordinator Demo'}).first();
    await row.click();
    await expect(app.page.getByTestId('project-workspace-view')).toBeVisible({timeout:30000});
    await expect(app.page.locator('.bot-chat-view')).toBeVisible();
    await expect(app.page.locator('.bot-chat-view').getByRole('textbox')).toBeVisible();
    const state = await invokeApi<{success:boolean; state:{coordinatorSessionId:string}}>(app.page,'projectWorkspace.state',project.projectId);
    expect(state.state.coordinatorSessionId).toBeTruthy();
    await app.page.locator('.bot-chat-view').getByRole('textbox').fill('Summarize project progress');
    await app.page.locator('.bot-chat-view').getByRole('button', {name:/Send|发送/}).click();
    await expect.poll(() => provider.requests.some((request) => request.toolNames.includes('project')), {timeout:60000}).toBe(true);
    await expect(app.page.locator('.bot-chat-view').getByText('Coordinator ready')).toBeVisible({timeout:30000});
    await expect(sidebar.getByRole('button',{name:/Personal Bot|个人 Bot/})).toBeVisible();
    await sidebar.getByRole('button',{name:/Personal Bot|个人 Bot/}).click();
    await expect(sidebar.getByRole('button',{name:/Personal Bot|个人 Bot/})).toHaveClass(/active/);
  } finally { await closeDuya(app.app); await provider.close(); }
});
