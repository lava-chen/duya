import React from 'react';
/**
 * MessageInput.test.tsx - smoke test after Plan 220 migration.
 *
 * Full integration tests of the MessageInput orchestrator are deferred
 * to Phase 8 (test coverage) — the orchestrator is too entangled with
 * IPC, slash commands, models, etc. to drive cleanly in isolation. This
 * smoke test just verifies that the component can mount after the
 * migration landed and that AttachmentBar is in the tree (smoke check
 * for the integration point).
 *
 * @vitest-environment jsdom
 */

import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

// Heavy modules that MessageInput transitively imports. We mock them out
// so the test runs in a lean environment. The icons list covers what
// MessageInput and useSlashCommands import directly — keeping it explicit
// (rather than a Proxy) avoids vitest ESM-interop hangs.
vi.mock('@/components/icons', () => ({
  ArrowUpIcon: () => null,
  SearchIcon: () => null,
  XIcon: () => null,
  StopIcon: () => null,
  XCircleIcon: () => null,
  PaperclipIcon: () => null,
  CheckIcon: () => null,
  CopyIcon: () => null,
  NotePencilIcon: () => null,
  ArrowCounterClockwiseIcon: () => null,
  ClockCounterClockwiseIcon: () => null,
  FileTextIcon: () => null,
  ExternalLinkIcon: () => null,
  CaretDownIcon: () => null,
  TelescopeIcon: () => null,
  PlusIcon: () => null,
  TerminalIcon: () => null,
  QuestionIcon: () => null,
  BrainIcon: () => null,
  GlobeSimpleIcon: () => null,
  ListChecksIcon: () => null,
  FeatherIcon: () => null,
  PlugIcon: () => null,
  SquareHalfIcon: () => null,
  ArrowsInLineVerticalIcon: () => null,
  // Plan 416: InlineTaskRow renders these icons when there are
  // tasks / git changes for the current turn.
  CircleIcon: () => null,
  SpinnerIcon: () => null,
  GitBranchIcon: () => null,
  // useSlashCommands item icon referenced during render (see PinIcon note).
  MousePointerClickIcon: () => null,
  // useSlashCommands references PinIcon in a popover item; the
  // popover isn't open in any smoke test, but the icon is referenced
  // during render so it must be in the mock.
  PinIcon: () => null,
  // MessageInput's render tree pulls in icons via the tools/registry
  // chain (working-tree WIP); mock them so the smoke tests mount.
  TargetArrowIcon: () => null,
  // Session mode chips (plan 413e) render ChatCircleIcon while a
  // session-level mode chip is visible.
  ChatCircleIcon: () => null,
  // Focus-mode popover item (useSlashCommands settingsItems) references
  // EyeIcon during render.
  EyeIcon: () => null,
  // Permission-mode composer selector (Ask / Auto / Bypass) renders these
  // icons at module scope in MessageInput.
  HandIcon: () => null,
  ShieldCheckIcon: () => null,
  ShieldWarningIcon: () => null,
}));

vi.mock('@/components/chat/SlashCommandPopover', () => ({
  SlashCommandPopover: () => null,
}));

vi.mock('@/components/chat/AttachmentMenu', () => ({
  AttachmentMenu: () => null,
}));

vi.mock('@/components/chat/ContextUsageRing', () => ({
  ContextUsageRing: () => null,
  ContextUsagePanel: () => null,
}));

vi.mock('@/components/chat/RichTextInput', () => ({
  RichTextInput: React.forwardRef<HTMLDivElement, { value: string; onChange: (value: string) => void; disabled?: boolean }>((props, ref) =>
    <div ref={ref} data-testid="rich-text-input" contentEditable={!props.disabled} suppressContentEditableWarning onInput={(event) => props.onChange(event.currentTarget.textContent ?? '')}>{props.value}</div>),
}));

vi.mock('@/components/chat/FileAttachmentCard', () => ({
  FileAttachmentCard: () => null,
}));

vi.mock('@/components/chat/AttachmentBar', () => ({
  AttachmentBar: ({ attachments, onRemove }: { attachments: Array<{ id: string; name: string }>; onRemove?: (id: string) => void }) =>
    <div data-testid="attachment-bar">{attachments.map((file) => <button type="button" key={file.id} onClick={() => onRemove?.(file.id)}>{file.name}</button>)}</div>,
}));

vi.mock('@/components/chat/InlineTaskRow', () => ({
  // Plan 416: InlineTaskRow is rendered inside MessageInput when
  // tasks/gitStatus props are passed. The smoke tests in this file
  // don't exercise it, so we mock it out to keep the import chain
  // slim (the real component pulls in usePanel → panels/registry →
  // CanvasToolbar, which uses icons the icons mock doesn't define).
  InlineTaskRow: () => null,
}));

vi.mock('@/components/chat/Popover', () => ({
  Popover: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({
    locale: 'en',
    t: (key: string) => key,
  }),
}));

const mocks = vi.hoisted(() => ({
  listProvidersIPC: vi.fn(),
}));

vi.mock('@/lib/ipc-client', () => ({
  listProvidersIPC: mocks.listProvidersIPC,
  listOutputStylesIPC: vi.fn().mockResolvedValue([]),
  saveDraftIPC: vi.fn().mockResolvedValue(undefined),
  getDraftIPC: vi.fn().mockResolvedValue(''),
}));

import { MessageInput, PermissionModeSelector, pickMessageMode, clearMessageModes } from '../MessageInput';

describe('MessageInput mode helpers (plan 413e)', () => {
  it('pickMessageMode returns an active mode', () => {
    expect(pickMessageMode(new Set(['plan-task']))).toBe('plan-task');
    expect(pickMessageMode(new Set(['research']))).toBe('research');
    expect(pickMessageMode(new Set(['goal']))).toBe('goal');
  });

  it('clearMessageModes keeps session modes', () => {
    const next = clearMessageModes(new Set(['plan-task', 'research']));
    expect(next.has('plan-task')).toBe(true);
    expect(next.has('research')).toBe(true);
  });
});

describe('MessageInput plan-task session toggle (plan 413e)', () => {
  it('restores plan-task from the planModeEnabled prop and reports toggle-off', async () => {
    const onPlanModeChange = vi.fn();
    render(
      <MessageInput
        onSend={() => {}}
        planModeEnabled
        onPlanModeChange={onPlanModeChange}
      />,
    );
    // The sync effect surfaces the persisted toggle as a chip.
    const chip = await screen.findByText('Plan Mode');
    fireEvent.click(chip);
    expect(onPlanModeChange).toHaveBeenCalledWith(false);
  });

  it('shows the plan-task chip only while the persisted toggle is on', async () => {
    const { rerender } = render(<MessageInput onSend={() => {}} />);
    expect(screen.queryByText('Plan Mode')).not.toBeInTheDocument();
    rerender(<MessageInput onSend={() => {}} planModeEnabled />);
    expect(await screen.findByText('Plan Mode')).toBeInTheDocument();
    rerender(<MessageInput onSend={() => {}} planModeEnabled={false} />);
    expect(screen.queryByText('Plan Mode')).not.toBeInTheDocument();
  });
});

describe('MessageInput goal mode session toggle (plan 413e)', () => {
  it('restores goal mode from the goalModeEnabled prop as a chip', async () => {
    render(<MessageInput onSend={() => {}} goalModeEnabled />);
    // The sync effect surfaces the persisted toggle as a Goal chip.
    const chip = await screen.findByText('goal');
    expect(chip).toBeInTheDocument();
  });

  it('reports toggle-off for goal mode via onGoalModeChange', async () => {
    const onGoalModeChange = vi.fn();
    render(
      <MessageInput
        onSend={() => {}}
        goalModeEnabled
        onGoalModeChange={onGoalModeChange}
      />,
    );
    const chip = await screen.findByText('goal');
    fireEvent.click(chip);
    expect(onGoalModeChange).toHaveBeenCalledWith(false);
  });
});

describe('MessageInput (Plan 220 smoke test)', () => {
  it('mounts and renders the unified AttachmentBar after migration', () => {
    render(<MessageInput onSend={() => {}} />);

    // AttachmentBar should be present (the empty-state still emits the
    // element via the mocked component).
    expect(screen.getByTestId('attachment-bar')).toBeInTheDocument();
  });

  // NOTE: the former "reports the selected model together with its provider"
  // case was removed — the standalone ModelSelector was replaced by the
  // unified slash-command popover (onSelectModel via useSlashCommands).
});

describe('full composer message editing', () => {
  const attachments = [{ id: 'one', name: 'first.png', type: 'image/png', url: 'data:image/png;base64,YWJj', size: 3 }, { id: 'two', name: 'second.png', type: 'image/png', url: 'data:image/png;base64,ZGVm', size: 3 }];
  it('restores attachments, allows removal, and submits the edited payload', async () => {
    const onSend = vi.fn();
    const { container } = render(<MessageInput onSend={onSend} editDraft={{ key: 'edit', text: 'compare', attachments }} />);
    expect(screen.getByTestId('rich-text-input')).toHaveTextContent('compare');
    fireEvent.click(screen.getByText('first.png'));
    fireEvent.submit(container.querySelector('form')!);
    await waitFor(() => expect(onSend).toHaveBeenCalled());
    expect(onSend.mock.calls[0][1]).toEqual([attachments[1]]);
    await waitFor(() => expect(screen.getByTestId('rich-text-input').textContent).toBe(''));
  });
  it('cancel restores the pre-existing draft without sending', () => {
    const onSend = vi.fn();
    const onCancelEdit = vi.fn();
    const { rerender } = render(<MessageInput onSend={onSend} onCancelEdit={onCancelEdit} />);
    fireEvent.input(screen.getByTestId('rich-text-input'), { target: { textContent: 'unsent draft' } });
    rerender(<MessageInput onSend={onSend} onCancelEdit={onCancelEdit} editDraft={{ key: 'edit', text: 'old message', attachments }} />);
    fireEvent.click(screen.getByText('mailbox.bubble.cancelEdit'));
    expect(screen.getByTestId('rich-text-input')).toHaveTextContent('unsent draft');
    expect(screen.queryByText('first.png')).toBeNull();
    expect(onCancelEdit).toHaveBeenCalledOnce();
    expect(onSend).not.toHaveBeenCalled();
  });
  it('failed submission preserves text and attachments for retry', async () => {
    const onSend = vi.fn().mockRejectedValue(new Error('Not saved'));
    const { container } = render(<MessageInput onSend={onSend} editDraft={{ key: 'edit', text: 'compare', attachments }} />);
    fireEvent.submit(container.querySelector('form')!);
    await screen.findByRole('alert');
    expect(screen.getByTestId('rich-text-input')).toHaveTextContent('compare');
    expect(screen.getByText('first.png')).toBeInTheDocument();
    expect(screen.getByText('second.png')).toBeInTheDocument();
  });
});


describe('PermissionModeSelector', () => {
  it('opens choices and sends only the selected permission mode', () => {
    const onChange = vi.fn();
    render(<PermissionModeSelector value="auto" onChange={onChange} compact />);
    fireEvent.click(screen.getByRole('button', { name: 'messageInput.permissionAuto' }));
    expect(screen.getByRole('menuitemradio', { name: 'messageInput.permissionAuto' })).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'messageInput.permissionAsk' }));
    expect(onChange).toHaveBeenCalledWith('ask');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });
});
