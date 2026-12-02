// @vitest-environment jsdom
/**
 * Unified new-chat stage layout tests.
 *
 * Verifies that NewChatView renders the unified NewChatStage layout:
 *   - inline context bar above the composer: Project -> Git branch -> Workspace
 *   - unchanged MessageInput composer in the center
 *   - dismissible starter prompt rows and subtle footer tip below
 *   - no standalone plan-mode pill, legacy greeting header, or recent-threads list
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';

const storeMocks = vi.hoisted(() => ({
  createThread: vi.fn(async () => ({ id: 'thread-1' })),
  setActiveThread: vi.fn(async () => undefined),
  addProjectFolder: vi.fn(),
  updateNewChatDraft: vi.fn(),
  clearNewChatDraft: vi.fn(),
  clearNewChatPresetProject: vi.fn(() => {
    storeMocks.newChatPresetProject = null;
  }),
  projects: [] as Array<{ workingDirectory: string; projectName: string }>,
  isHydrated: true,
  newChatDraft: { text: '', attachments: [], hasContent: false },
  newChatPresetProject: null as { workingDirectory: string; projectName: string } | null,
}));

const gitMocks = vi.hoisted(() => ({
  getGitRepoState: vi.fn(async () => ({ isGitRepo: false as boolean, branch: undefined as string | undefined })),
  getGitBranches: vi.fn(async () => ({ isGitRepo: false as boolean, locals: [], remotes: [] })),
}));

vi.mock('@/stores/conversation-store', () => ({
  useConversationStore: (selector?: (state: typeof storeMocks) => unknown) =>
    typeof selector === 'function' ? selector(storeMocks) : storeMocks,
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({
    t: (k: string) => k,
    locale: 'en',
  }),
}));

vi.mock('@/hooks/useSettings', () => ({
  useSettings: () => ({
    settings: {},
    save: vi.fn(async () => undefined),
    loading: false,
  }),
}));

vi.mock('@/lib/ipc-client', () => ({
  getActiveProviderIPC: vi.fn(async () => null),
  listProvidersIPC: vi.fn(async () => []),
  updateThreadIPC: vi.fn(async () => undefined),
}));

vi.mock('@/lib/git-ipc', () => ({
  EMPTY_REPO_STATE: { isGitRepo: false },
  getGitRepoState: gitMocks.getGitRepoState,
  getGitBranches: gitMocks.getGitBranches,
}));

vi.mock('@/components/ui/InputDialog', () => ({ InputDialog: () => null }));

// The composer is heavy and unchanged; stub it out.
vi.mock('../MessageInput', () => ({
  MessageInput: () => <div data-testid="message-input" />,
}));

import { NewChatView } from '../NewChatView';

describe('NewChatView unified stage layout', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.removeItem('duya:new-chat-dismissed-starters');
    window.localStorage.removeItem('duya:new-chat-tip-dismissed');
    storeMocks.projects = [];
    storeMocks.newChatPresetProject = null;
    storeMocks.newChatDraft = { text: '', attachments: [], hasContent: false };
    gitMocks.getGitRepoState.mockResolvedValue({ isGitRepo: false, branch: undefined });
    gitMocks.getGitBranches.mockResolvedValue({ isGitRepo: false, locals: [], remotes: [] });
  });

  it('renders the inline context bar, composer, dismissible starters, and footer tip in order', () => {
    const { container } = render(<NewChatView onSendMessage={vi.fn()} />);

    const inner = container.querySelector('.new-chat-stage-inner');
    expect(inner).toBeTruthy();

    const sections = Array.from(inner!.children).map((el) => el.className);
    expect(sections[0]).toContain('new-chat-context-bar');
    expect(sections[1]).toContain('new-chat-stage-composer');
    expect(sections[2]).toContain('new-chat-starters-wrap');
    expect(sections[3]).toContain('new-chat-stage-tip');
  });

  it('shows "start from scratch" when no project is selected and displays workspace trigger', () => {
    render(<NewChatView onSendMessage={vi.fn()} />);
    expect(screen.getByTestId('new-chat-project-trigger').textContent).toContain('chat.startFromScratch');
    expect(screen.getByTestId('new-chat-env-indicator').textContent).toContain('chat.envLocal');
  });

  it('shows project, git branch, and workspace selectors in order when in a git repo', async () => {
    storeMocks.projects = [{ workingDirectory: '/home/dev/duya', projectName: 'duya' }];
    storeMocks.newChatPresetProject = { workingDirectory: '/home/dev/duya', projectName: 'duya' };
    gitMocks.getGitRepoState.mockResolvedValueOnce({ isGitRepo: true, branch: 'master' });

    render(<NewChatView onSendMessage={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByTestId('new-chat-project-trigger').textContent).toContain('duya');
      expect(screen.getByTestId('new-chat-branch-indicator').textContent).toContain('master');
      expect(screen.getByTestId('new-chat-env-indicator').textContent).toContain('chat.envLocal');
    });
  });

  it('does not render standalone plan-mode pills, legacy greeting, or recent-threads list', () => {
    const { container } = render(<NewChatView onSendMessage={vi.fn()} />);
    expect(container.querySelector('.new-chat-quick-pills')).toBeNull();
    expect(container.querySelector('.new-chat-title')).toBeNull();
    expect(container.querySelector('.welcome-recent')).toBeNull();
    expect(container.querySelector('.recent-list')).toBeNull();
  });

  it('dismisses starter rows one by one and persists dismissed ids', () => {
    render(<NewChatView onSendMessage={vi.fn()} />);
    expect(screen.getAllByRole('listitem')).toHaveLength(4);

    fireEvent.click(screen.getByTestId('new-chat-starter-dismiss-plan'));
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
    expect(JSON.parse(window.localStorage.getItem('duya:new-chat-dismissed-starters') || '[]')).toEqual(['plan']);
    expect(storeMocks.updateNewChatDraft).not.toHaveBeenCalled();
  });

  it('dismisses the rotating bottom tip when its close button is clicked', () => {
    render(<NewChatView onSendMessage={vi.fn()} />);
    expect(screen.getByTestId('new-chat-stage-tip')).toBeTruthy();

    fireEvent.click(screen.getByTestId('new-chat-tip-dismiss'));
    expect(screen.queryByTestId('new-chat-stage-tip')).toBeNull();
    expect(window.localStorage.getItem('duya:new-chat-tip-dismissed')).toBe('1');
  });

  it('populates the draft when a starter prompt row is clicked', () => {
    render(<NewChatView onSendMessage={vi.fn()} />);
    const starters = screen.getAllByRole('listitem');
    expect(starters.length).toBeGreaterThanOrEqual(4);
    const firstRowButton = starters[0]!.querySelector('.new-chat-starter-row')!;
    fireEvent.click(firstRowButton);
    expect(storeMocks.updateNewChatDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'chat.starter.plan.prompt',
        hasContent: true,
      }),
    );
  });
});
