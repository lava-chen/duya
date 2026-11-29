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
    await expect(sidebar.getByTestId('nav-projects')).toHaveCount(0);
    await expect(sidebar.getByTestId('nav-workflow')).toHaveCount(0);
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
    const coordinator = await invokeApi<{ title: string }>(app.page, 'thread.get', state.state.coordinatorSessionId);
    await expect(sidebar.getByText(coordinator.title, { exact: true })).toHaveCount(0);
    await app.page.locator('.bot-chat-view').getByRole('textbox').fill('Summarize project progress');
    await app.page.locator('.bot-chat-view').getByRole('button', {name:/Send|发送/}).click();
    await expect.poll(() => provider.requests.some((request) => request.toolNames.includes('project')), {timeout:60000}).toBe(true);
    await expect(app.page.locator('.bot-chat-view').getByText('Coordinator ready')).toBeVisible({timeout:30000});
    const personalBot = sidebar.getByRole('button', { name: /Personal Bot|个人 Bot/ });
    await personalBot.click();
    await expect(personalBot).toHaveClass(/active/);
    await expect(app.page.getByTestId('project-workspace-view')).toHaveCount(0);
    await expect(app.page.locator('.bot-chat-view').getByRole('textbox')).toBeVisible();
    await expect(row).toBeVisible();
    await expect(sidebar.getByText('Example session', { exact: true })).toBeVisible();
    await expect(sidebar.getByTestId('nav-apps')).toBeVisible();

    await row.click();
    await expect(app.page.getByTestId('project-workspace-view')).toBeVisible();
    await personalBot.click();
    await expect(personalBot).toHaveClass(/active/);
    const listThreadIds = async () => (await invokeApi<Array<{ id: string }>>(app.page, 'thread.list')).map(({ id }) => id).sort();
    const beforeBotTurns = await listThreadIds();
    const botChat = app.page.locator('.bot-chat-view');
    await botChat.getByRole('textbox').fill('Remember this personal detail');
    await botChat.getByRole('button', { name: /Send|发送/ }).click();
    const requestWith = (prompt: string) => provider.requests.find((request) =>
      JSON.stringify(request.messages ?? []).includes(prompt));
    await expect.poll(() => Boolean(requestWith('Remember this personal detail')), { timeout: 30000 }).toBe(true);
    await expect(botChat.getByRole('button', { name: /Stop|停止/ })).toHaveCount(0, { timeout: 30000 });
    await botChat.getByRole('textbox').fill('What detail did I share?');
    await botChat.getByRole('button', { name: /Send|发送/ }).click();
    await expect.poll(() => Boolean(requestWith('What detail did I share?')), { timeout: 30000 }).toBe(true);
    const context = JSON.stringify(requestWith('What detail did I share?')?.messages ?? []);
    expect(context).toContain('Remember this personal detail');
    expect(context).not.toContain('Summarize project progress');
    await expect(botChat.getByRole('button', { name: /Stop|停止/ })).toHaveCount(0, { timeout: 30000 });

    expect(await listThreadIds()).toEqual([...new Set([...beforeBotTurns, 'bot:personal-bot'])].sort());
    const personal = await invokeApi<{ title: string }>(app.page, 'thread.get', 'bot:personal-bot');
    await expect(sidebar.locator('.thread-item-title').filter({ hasText: personal.title })).toHaveCount(0);
    await row.click();
    await expect(app.page.getByTestId('project-workspace-view')).toBeVisible();
    await expect(botChat.getByText('Summarize project progress')).toBeVisible();
    await expect(botChat.getByText('Remember this personal detail')).toHaveCount(0);
    const reopened = await invokeApi<typeof state>(app.page, 'projectWorkspace.state', project.projectId);
    expect(reopened.state.coordinatorSessionId).toBe(state.state.coordinatorSessionId);

    const bots = await invokeApi<Array<{ id: string }>>(app.page, 'configAgents.listBots');
    expect(bots.filter(({ id }) => id.startsWith('personal-bot')).map(({ id }) => id)).toEqual(['personal-bot']);
    const beforeOrdinaryChat = await listThreadIds();
    await row.hover();
    await row.locator('.project-group-add-btn').click();
    const newChat = app.page.locator('.new-chat-composer');
    await newChat.locator('[contenteditable="true"]').fill('Ordinary project conversation');
    await newChat.getByRole('button', { name: 'Send', exact: true }).click();
    await expect.poll(async () => (await listThreadIds()).filter((id) => !beforeOrdinaryChat.includes(id)).length).toBe(1);
    const [ordinaryId] = (await listThreadIds()).filter((id) => !beforeOrdinaryChat.includes(id));
    const ordinary = await invokeApi<{ agent_profile_id: string; working_directory: string }>(app.page, 'thread.get', ordinaryId);
    expect(ordinary.working_directory).toBe(workspace);
    expect([null, 'general-purpose']).toContain(ordinary.agent_profile_id);
    await expect.poll(() => Boolean(requestWith('Ordinary project conversation')), { timeout: 30000 }).toBe(true);
    const ordinaryContext = JSON.stringify(requestWith('Ordinary project conversation')?.messages ?? []);
    expect(ordinaryContext).not.toContain('Summarize project progress');
    expect(ordinaryContext).not.toContain('Remember this personal detail');
    await expect(app.page.getByRole('main').getByText('Coordinator ready', { exact: true })).toBeVisible();
    await expect(app.page.getByTestId('project-workspace-view')).toHaveCount(0);

    await expect(sidebar.getByRole('button', { name: /^(Extensions|扩展)$/ })).toHaveCount(0);
    await sidebar.getByTestId('nav-apps').click();
    await expect(app.page.getByRole('heading', { name: /^(Apps|应用)$/ })).toBeVisible();
    const installedTab = app.page.getByRole('tab', { name: /Installed|已安装/ });
    const marketplaceTab = app.page.getByRole('tab', { name: /Marketplace|市场/ });
    await expect(installedTab).toHaveAttribute('aria-selected', 'true');
    await marketplaceTab.click();
    await expect(marketplaceTab).toHaveAttribute('aria-selected', 'true');
  } finally { await closeDuya(app.app); await provider.close(); }
});
