/**
 * NewChatStage — unified layout for every empty / new-chat surface
 * (home landing, lazy new-chat draft, and empty draft sessions in ChatView).
 *
 * Keeps the existing `MessageInput` composer component unchanged inside the
 * centered column, surrounded by:
 *   1. Inline context selector bar above the composer:
 *      - 1st: Project / Repo selector (searchable dropdown)
 *      - 2nd: Git branch selector (searchable dropdown when in a git repo)
 *      - 3rd: Execution workspace selector (This Computer / SSH)
 *   2. The unchanged composer slot (`children`)
 *   3. Dismissible starter prompt rows with hairline dividers
 *   4. Subtle slash-command / context tip at the bottom
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useConversationStore } from '@/stores/conversation-store';
import { useTranslation } from '@/hooks/useTranslation';
import {
  getGitBranches,
  getGitRepoState,
  EMPTY_REPO_STATE,
  type GitBranchRef,
  type GitRepositoryState,
} from '@/lib/git-ipc';
import {
  CheckIcon,
  ChevronDownIcon,
  CloudIcon,
  CodeIcon,
  DatabaseIcon,
  LaptopIcon,
  MagnifyingGlassIcon,
  SlidersHorizontalIcon,
  SparkleIcon,
  XIcon,
} from '@/components/icons';
import { DropdownMenu, type MenuAction } from '@/components/ui/DropdownMenu';
import {
  OpenWorkspacePopover,
  type WorkspaceProjectOption,
} from '@/components/layout/sidebar/OpenWorkspacePopover';

export interface NewChatStageProject {
  workingDirectory: string;
  projectName: string;
}

export interface NewChatStageProps {
  selectedProject: NewChatStageProject | null;
  onSelectProject: (project: NewChatStageProject) => void;
  onNewBlankProject: () => void;
  onUseExistingFolder: () => void;
  /** Optional: switch to a no-project ("Start from scratch") session. */
  onNewNoProjectSession?: () => void;
  /** When false the surface cannot bind a local workspace folder. */
  workspaceSelectionEnabled?: boolean;
  /** Called when the user clicks a starter prompt row. */
  onSelectStarter?: (prompt: string) => void;
  /** The existing MessageInput composer (and any adjacent banners). */
  children: React.ReactNode;
}

const DISMISSED_STARTERS_KEY = 'duya:new-chat-dismissed-starters';
const TIP_DISMISSED_KEY = 'duya:new-chat-tip-dismissed';
const TIP_ROTATE_INTERVAL_MS = 8000;

function readDismissedStarters(): string[] {
  try {
    if (typeof window === 'undefined') return [];
    const raw = window.localStorage.getItem(DISMISSED_STARTERS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function writeDismissedStarters(ids: readonly string[]): void {
  try {
    if (typeof window === 'undefined') return;
    if (ids.length === 0) {
      window.localStorage.removeItem(DISMISSED_STARTERS_KEY);
    } else {
      window.localStorage.setItem(DISMISSED_STARTERS_KEY, JSON.stringify(ids));
    }
  } catch {
    // Ignore storage errors in restricted contexts.
  }
}

function readTipDismissed(): boolean {
  try {
    return typeof window !== 'undefined' && window.localStorage.getItem(TIP_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

function writeTipDismissed(dismissed: boolean): void {
  try {
    if (typeof window === 'undefined') return;
    if (dismissed) {
      window.localStorage.setItem(TIP_DISMISSED_KEY, '1');
    } else {
      window.localStorage.removeItem(TIP_DISMISSED_KEY);
    }
  } catch {
    // Ignore storage errors in restricted contexts.
  }
}

const STAGE_TIPS = [
  {
    id: 'slash',
    prefixKey: 'chat.stageTip.slash.prefix',
    codeKey: 'chat.stageTip.slash.code',
    suffixKey: 'chat.stageTip.slash.suffix',
  },
  {
    id: 'at',
    prefixKey: 'chat.stageTip.at.prefix',
    codeKey: 'chat.stageTip.at.code',
    suffixKey: 'chat.stageTip.at.suffix',
  },
  {
    id: 'plan',
    prefixKey: 'chat.stageTip.plan.prefix',
    codeKey: 'chat.stageTip.plan.code',
    suffixKey: 'chat.stageTip.plan.suffix',
  },
  {
    id: 'perm',
    prefixKey: 'chat.stageTip.perm.prefix',
    codeKey: 'chat.stageTip.perm.code',
    suffixKey: 'chat.stageTip.perm.suffix',
  },
] as const;

const STARTER_ITEMS = [
  {
    id: 'plan',
    icon: <SlidersHorizontalIcon size={15} />,
    titleKey: 'chat.starter.plan.title',
    descKey: 'chat.starter.plan.desc',
    promptKey: 'chat.starter.plan.prompt',
  },
  {
    id: 'debug',
    icon: <CodeIcon size={15} />,
    titleKey: 'chat.starter.debug.title',
    descKey: 'chat.starter.debug.desc',
    promptKey: 'chat.starter.debug.prompt',
  },
  {
    id: 'review',
    icon: <DatabaseIcon size={15} />,
    titleKey: 'chat.starter.review.title',
    descKey: 'chat.starter.review.desc',
    promptKey: 'chat.starter.review.prompt',
  },
  {
    id: 'explore',
    icon: <SparkleIcon size={15} />,
    titleKey: 'chat.starter.explore.title',
    descKey: 'chat.starter.explore.desc',
    promptKey: 'chat.starter.explore.prompt',
  },
] as const;

export function NewChatStage({
  selectedProject,
  onSelectProject,
  onNewBlankProject,
  onUseExistingFolder,
  onNewNoProjectSession,
  workspaceSelectionEnabled = true,
  onSelectStarter,
  children,
}: NewChatStageProps) {
  const { projects, isHydrated } = useConversationStore(
    useShallow((s) => ({
      projects: s.projects,
      isHydrated: s.isHydrated,
    })),
  );
  const { t } = useTranslation();

  const [isBranchMenuOpen, setIsBranchMenuOpen] = useState(false);
  const [branchSearch, setBranchSearch] = useState('');
  const [branches, setBranches] = useState<GitBranchRef[]>([]);
  const [selectedBranch, setSelectedBranch] = useState<string | undefined>(undefined);

  const [isWorkspaceMenuOpen, setIsWorkspaceMenuOpen] = useState(false);

  const [repoState, setRepoState] = useState<GitRepositoryState>(EMPTY_REPO_STATE);
  const [dismissedStarters, setDismissedStarters] = useState<string[]>(readDismissedStarters);
  const [tipDismissed, setTipDismissed] = useState<boolean>(readTipDismissed);
  const [tipIndex, setTipIndex] = useState(0);

  // Rotate the bottom tip periodically until dismissed.
  useEffect(() => {
    if (tipDismissed) return;
    const timer = window.setInterval(() => {
      setTipIndex((prev) => (prev + 1) % STAGE_TIPS.length);
    }, TIP_ROTATE_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [tipDismissed]);

  const selectedCwd = selectedProject?.workingDirectory ?? '';

  // Query git repo state once per selected working directory.
  useEffect(() => {
    let cancelled = false;
    setSelectedBranch(undefined);
    setBranches([]);
    if (!selectedCwd) {
      setRepoState(EMPTY_REPO_STATE);
      return;
    }
    void getGitRepoState(selectedCwd)
      .then((state) => {
        if (!cancelled) setRepoState(state);
      })
      .catch(() => {
        if (!cancelled) setRepoState(EMPTY_REPO_STATE);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedCwd]);

  // Lazily load branch list when the branch dropdown is opened.
  useEffect(() => {
    if (!isBranchMenuOpen || !selectedCwd || !repoState.isGitRepo) return;
    let cancelled = false;
    void getGitBranches(selectedCwd)
      .then((res) => {
        if (cancelled || !res.isGitRepo) return;
        setBranches([...res.locals, ...res.remotes]);
      })
      .catch(() => {
        if (!cancelled) setBranches([]);
      });
    return () => {
      cancelled = true;
    };
  }, [isBranchMenuOpen, selectedCwd, repoState.isGitRepo]);

  const closeBranchMenu = useCallback(() => {
    setIsBranchMenuOpen(false);
    setBranchSearch('');
  }, []);

  const workspaceProjectOptions = useMemo<WorkspaceProjectOption[]>(
    () =>
      projects.map((p) => ({
        id: p.workingDirectory,
        name: p.projectName,
        path: p.workingDirectory,
      })),
    [projects],
  );

  const handleSelectWorkspaceProject = useCallback(
    (project: WorkspaceProjectOption) => {
      onSelectProject({
        workingDirectory: project.path,
        projectName: project.name,
      });
    },
    [onSelectProject],
  );

  const handleDismissStarter = useCallback((id: string) => {
    setDismissedStarters((prev) => {
      if (prev.includes(id)) return prev;
      const next = [...prev, id];
      writeDismissedStarters(next);
      return next;
    });
  }, []);

  const handleDismissTip = useCallback(() => {
    setTipDismissed(true);
    writeTipDismissed(true);
  }, []);

  const visibleStarters = useMemo(
    () => STARTER_ITEMS.filter((item) => !dismissedStarters.includes(item.id)),
    [dismissedStarters],
  );

  const currentTip = STAGE_TIPS[tipIndex] ?? STAGE_TIPS[0];

  const activeBranch = selectedBranch ?? (repoState.isGitRepo ? repoState.branch ?? repoState.head : undefined);

  const filteredBranches = useMemo(() => {
    const q = branchSearch.trim().toLocaleLowerCase();
    if (!q) return branches;
    return branches.filter((b) => b.name.toLocaleLowerCase().includes(q));
  }, [branches, branchSearch]);

  const branchMenuItems: MenuAction[] = useMemo(() => {
    if (filteredBranches.length === 0) {
      return [
        {
          kind: 'action',
          id: 'no-branch-match',
          label: activeBranch ?? t('chat.noBranchesFound'),
          disabled: true,
          onSelect: () => undefined,
        },
      ];
    }
    return filteredBranches.map((branch, idx) => {
      const isCurrent = branch.name === activeBranch || (!selectedBranch && branch.current);
      return {
        kind: 'action',
        id: `${idx}:${branch.name}`,
        label: branch.name,
        iconRight: isCurrent ? <CheckIcon size={12} /> : undefined,
        onSelect: () => {
          setSelectedBranch(branch.name);
          closeBranchMenu();
        },
      };
    });
  }, [filteredBranches, activeBranch, selectedBranch, closeBranchMenu, t]);

  const workspaceMenuItems: MenuAction[] = useMemo(
    () => [
      {
        kind: 'action',
        id: 'local',
        label: t('chat.envLocal'),
        iconLeft: <LaptopIcon size={13} />,
        iconRight: <CheckIcon size={12} />,
        onSelect: () => setIsWorkspaceMenuOpen(false),
      },
      {
        kind: 'action',
        id: 'ssh',
        label: t('chat.envSsh'),
        iconLeft: <CloudIcon size={13} />,
        disabled: true,
        onSelect: () => undefined,
      },
    ],
    [t],
  );

  const branchMenuHeader = (
    <div
      className="flex items-center gap-2"
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <MagnifyingGlassIcon size={12} style={{ color: 'var(--muted)', flexShrink: 0 }} />
      <input
        autoFocus
        type="text"
        value={branchSearch}
        onChange={(e) => setBranchSearch(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            closeBranchMenu();
          }
        }}
        placeholder={t('chat.searchBranchesPlaceholder')}
        className="w-full bg-transparent text-xs outline-none"
        style={{ color: 'var(--text)' }}
      />
    </div>
  );

  const projectLabel = selectedProject?.projectName || t('chat.startFromScratch');

  return (
    <div className="new-chat-stage" data-testid="new-chat-stage">
      <div className="new-chat-stage-inner">
        {/* Inline context bar directly above the composer: Project (OpenWorkspacePopover) -> Git Branch -> Workspace */}
        <div className="new-chat-context-bar" data-testid="new-chat-context-bar">
          {workspaceSelectionEnabled ? (
            <OpenWorkspacePopover
              projects={workspaceProjectOptions}
              selectedProjectPath={selectedProject?.workingDirectory ?? null}
              onSelectProject={handleSelectWorkspaceProject}
              onOpenExistingFolder={onUseExistingFolder}
              onNewFolder={onNewBlankProject}
              onStartFromScratch={onNewNoProjectSession}
              renderTrigger={({ ref, open, toggle }) => (
                <button
                  ref={ref}
                  type="button"
                  className="new-chat-context-trigger"
                  data-testid="new-chat-project-trigger"
                  disabled={!isHydrated}
                  aria-expanded={open}
                  title={selectedCwd || projectLabel}
                  onClick={toggle}
                >
                  <span className="new-chat-context-trigger-label">{projectLabel}</span>
                  <ChevronDownIcon size={12} />
                </button>
              )}
            />
          ) : (
            <span className="new-chat-context-static" data-testid="new-chat-project-trigger">
              {projectLabel}
            </span>
          )}

          {activeBranch && (
            <DropdownMenu
              open={isBranchMenuOpen}
              onOpenChange={(next) => {
                setIsBranchMenuOpen(next);
                if (!next) setBranchSearch('');
              }}
              header={branchMenuHeader}
              items={branchMenuItems}
              side="below"
              align="start"
              className="new-chat-branch-menu"
              trigger={
                <button
                  type="button"
                  className="new-chat-context-trigger"
                  data-testid="new-chat-branch-indicator"
                  title={activeBranch}
                >
                  <span className="new-chat-context-trigger-label">{activeBranch}</span>
                  <ChevronDownIcon size={12} />
                </button>
              }
            />
          )}

          <DropdownMenu
            open={isWorkspaceMenuOpen}
            onOpenChange={setIsWorkspaceMenuOpen}
            items={workspaceMenuItems}
            side="below"
            align="start"
            className="new-chat-workspace-menu"
            trigger={
              <button
                type="button"
                className="new-chat-context-trigger"
                data-testid="new-chat-env-indicator"
              >
                <LaptopIcon size={13} />
                <span>{t('chat.envLocal')}</span>
                <ChevronDownIcon size={12} />
              </button>
            }
          />
        </div>

        {/* Unchanged MessageInput composer slot */}
        <div className="new-chat-stage-composer">{children}</div>

        {/* Per-item dismissible starter prompt rows */}
        {onSelectStarter && visibleStarters.length > 0 && (
          <div className="new-chat-starters-wrap" data-testid="new-chat-starters">
            <div className="new-chat-starters" role="list">
              {visibleStarters.map((item) => (
                <div key={item.id} role="listitem" className="new-chat-starter-item">
                  <button
                    type="button"
                    className="new-chat-starter-row"
                    onClick={() => onSelectStarter(t(item.promptKey))}
                  >
                    <span className="new-chat-starter-icon">{item.icon}</span>
                    <span className="new-chat-starter-title">{t(item.titleKey)}</span>
                    <span className="new-chat-starter-desc">{t(item.descKey)}</span>
                  </button>
                  <button
                    type="button"
                    className="new-chat-starter-dismiss"
                    data-testid={`new-chat-starter-dismiss-${item.id}`}
                    aria-label={t('chat.dismissStarter')}
                    title={t('chat.dismissStarter')}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleDismissStarter(item.id);
                    }}
                  >
                    <XIcon size={12} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Rotating dismissible footer tip */}
        {!tipDismissed && (
          <div className="new-chat-stage-tip" data-testid="new-chat-stage-tip">
            <span className="new-chat-stage-tip-text">
              <span>{t(currentTip.prefixKey)}</span>
              <code className="new-chat-stage-tip-code">{t(currentTip.codeKey)}</code>
              <span>{t(currentTip.suffixKey)}</span>
            </span>
            <button
              type="button"
              className="new-chat-stage-tip-dismiss"
              data-testid="new-chat-tip-dismiss"
              aria-label={t('chat.dismissTip')}
              title={t('chat.dismissTip')}
              onClick={handleDismissTip}
            >
              <XIcon size={12} />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
