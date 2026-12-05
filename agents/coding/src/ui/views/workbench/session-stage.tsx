import { attachmentAccept, CodingAttachmentDrafts, CodingAttachments, DraftAttachments } from "../../coding-attachments";
import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Icon, IconButton, Menu, MenuItem, MenuSearch, MenuSeparator, MenuSubmenu } from "@duya/ui/primitives";
import { EmptyState } from "@duya/ui/workspace";
import { getAgentCommands, getReasoningEffort, isSessionRunning, projectSubagentTasks } from "../../../presentation/index.js";
import type { UiShellRenderProps } from "../../extensions/types";
import { useUiLocale } from "../../workbench/runtime/locale";
import { shellMessages } from "../../workbench/messages";
import { useModelCatalog } from "../../workbench/runtime/models";
import { SessionApproval, SessionPermissionMenu } from "./session-permissions";
import { SubagentTasks } from "./subagent-tasks";
import { CodingComposer } from "./coding-composer";
import styles from "./conversation-stage.module.css";
import { ContextUsageMenu } from "../../workbench/context-usage";
import { UiSessionTimeline } from "../../workbench/runtime/activation";

/** Latest model profile used by the session, shown when the host exposes no model catalog. */
function activeModelProfile(projection: UiShellRenderProps["projection"]): string | null {
  const entries = projection?.entries ?? [];
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.kind !== "conversation.assistant_turn") continue;
    const profile = (entry.data as { modelProfile?: unknown }).modelProfile;
    if (typeof profile === "string" && profile) return profile;
  }
  return null;
}

/** The default central view is replaceable independently of the shell layout. */
export function SessionStage({
  projection, sessions, registry, markdown, theme, rawMode, workspaceMeta, newChat, permissionSession, onRunAgentCommand, onSend, onSteer, onCancel, onCreateSession, onChooseWorkspace, onRespondInteraction, onSelectSession, openPanel,
}: UiShellRenderProps) {
  const [draft, setDraft] = useState("");
  const [newDraft, setNewDraft] = useState("");
  const [atBottom, setAtBottom] = useState(true);
  const [addQuery, setAddQuery] = useState("");
  const [modelQuery, setModelQuery] = useState("");
  const [effortError, setEffortError] = useState<{ actorId: string; message: string }>();
  const [composerCard, setComposerCard] = useState<HTMLDivElement | null>(null);
  const scrollRegion = useRef<HTMLDivElement>(null);
  const locale = useUiLocale();
  const zh = locale.toLowerCase().startsWith("zh");
  const labels = shellMessages(zh ? "zh" : "en");
  const attachmentPort = useContext(CodingAttachments);
  const picker = useRef<HTMLInputElement>(null);
  const attachmentScope = newChat ? "new" : projection?.actorId ?? "none";
  const activeScope = useRef(attachmentScope);
  activeScope.current = attachmentScope;
  const draftPort = useContext(CodingAttachmentDrafts);
  const attachmentDraft = draftPort?.byScope[attachmentScope];
  const [attachmentError, setAttachmentError] = useState<{ scope: string; message: string }>();
  const [sending, setSending] = useState(false);
  const submitPending = useRef(false);
  const drafts = attachmentDraft?.drafts ?? [];
  const attach = attachmentPort && draftPort ? (files: readonly File[], origin: "local_file" | "clipboard" = "local_file") => {
    if (sending || newChat?.pending) return;
    setAttachmentError(undefined);
    draftPort.add(attachmentScope, files, { kind: origin });
  } : undefined;
  const models = useModelCatalog();
  const running = Boolean(projection && isSessionRunning(projection));
  const subagents = useMemo(() => projection ? projectSubagentTasks(projection) : [], [projection]);
  const effort = useMemo(() => projection && onRunAgentCommand
    ? getAgentCommands(projection).find(command => command.name === "effort" && !command.clientAction)
    : undefined, [projection, onRunAgentCommand]);
  const currentEffort = useMemo(() => projection ? getReasoningEffort(projection) : "default", [projection]);
  const effortLabels: Record<string, string> = zh
    ? { default: "模型默认", low: "低", medium: "中", high: "高", xhigh: "极高" }
    : { default: "Model default", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high" };
  const effortControl = effort?.choices?.length && projection && onRunAgentCommand ? (
    <MenuSubmenu label={labels.reasoningEffort} value={effortLabels[currentEffort] ?? currentEffort}>
      {running && <div className={styles.menuStatus}>{labels.reasoningBusy}</div>}
      {effort.choices.map(choice => (
        <MenuItem key={choice.value} checked={choice.value === currentEffort} disabled={running}
          title={choice.description} onClick={() => {
            setEffortError(undefined);
            void onRunAgentCommand(effort.name, choice.value).catch(error => {
              setEffortError({ actorId: projection.actorId, message: error instanceof Error ? error.message : String(error) });
            });
          }}>{effortLabels[choice.value] ?? choice.value}</MenuItem>
      ))}
    </MenuSubmenu>
  ) : null;
  const modelProfile = useMemo(() => activeModelProfile(projection), [projection]);
  const activeWorkspace = sessions?.find(session => session.actorId === projection?.actorId)?.workspace ?? null;
  const activated = useMemo(() => ({
    registry, shell: null, markdown,
  }), [registry, markdown]);
  // Nothing sent yet: the composer opens up and leads with the session context.
  const expanded = Boolean(newChat) || !projection || projection.entries.length === 0;

  const trackScroll = useCallback(() => {
    const node = scrollRegion.current;
    if (!node) return;
    setAtBottom(node.scrollHeight - node.scrollTop - node.clientHeight < 24);
  }, []);

  useEffect(() => {
    trackScroll();
  }, [trackScroll, projection?.entries.length]);

  const scrollToBottom = useCallback(() => {
    const node = scrollRegion.current;
    if (!node) return;
    node.scrollTo({ top: node.scrollHeight, behavior: "smooth" });
  }, []);

  const contextActions = useMemo(() => {
    const actions: { id: string; label: string; icon: "plus" | "folderPlus" | "files" | "changes" | "terminal"; run(): void }[] = [];
    if (onCreateSession) actions.push({ id: "new", label: labels.newChat, icon: "plus", run: () => void onCreateSession() });
    if (onChooseWorkspace) actions.push({ id: "workspace", label: labels.chooseWorkspace, icon: "folderPlus", run: () => onChooseWorkspace() });
    if (openPanel) {
      actions.push(
        { id: "files", label: labels.files, icon: "files", run: () => openPanel("builtin.files") },
        { id: "changes", label: labels.changes, icon: "changes", run: () => openPanel("builtin.code-review") },
        { id: "terminal", label: labels.terminal, icon: "terminal", run: () => openPanel("builtin.terminal") },
      );
    }
    const needle = addQuery.trim().toLowerCase();
    return needle ? actions.filter(action => action.label.toLowerCase().includes(needle)) : actions;
  }, [onCreateSession, onChooseWorkspace, openPanel, addQuery, labels]);

  const workspaceLabel = workspaceMeta?.name || labels.localWorkspace;
  const context = (
    <>
      {onChooseWorkspace ? (
        <Menu label={labels.chooseWorkspace} placement="top-start"
          triggerClassName="duya-menu-trigger"
          trigger={<><span>{workspaceLabel}</span><Icon name="chevronDown" size="sm" /></>}>
          <MenuItem icon="folderPlus" onClick={() => onChooseWorkspace()}>{labels.chooseWorkspace}</MenuItem>
        </Menu>
      ) : <span>{workspaceLabel}</span>}
      {workspaceMeta?.branch ? <span><Icon name="branch" size="sm" />{workspaceMeta.branch}</span> : null}
      {workspaceMeta?.environment ? <span>{workspaceMeta.environment}</span> : null}
    </>
  );
  const approvals = projection?.pendingTraps.filter(trap => trap.kind === "permission_approval" && trap.status === "OPEN") ?? [];
  const meta = (
    <>
      {workspaceMeta?.branch ? <span><Icon name="branch" size="sm" />{workspaceMeta.branch}</span> : null}
      {workspaceMeta?.environment ? <span>{workspaceMeta.environment}</span> : null}
      {(permissionSession || projection) && <span className={styles.sessionControls}>
        {permissionSession && <SessionPermissionMenu key={permissionSession.actorId} session={permissionSession} zh={zh}
          blocked={running || approvals.length > 0} />}
        {projection && <ContextUsageMenu key={projection.actorId} projection={projection} locale={locale} onRun={onRunAgentCommand} />}
      </span>}
    </>
  );

  const displayedModel = models.selectedName ?? (modelProfile && modelProfile !== "default" ? modelProfile : labels.model);
  const modelNeedle = modelQuery.trim().toLowerCase();
  const visibleModels = models.options.filter(option => `${option.name} ${option.modelId} ${option.accountLabel}`.toLowerCase().includes(modelNeedle));
  const modelSelector = models.available || effortControl ? (
    <Menu label={labels.model} placement="top-end" triggerClassName={`duya-menu-trigger ${styles.modelTrigger}`}
      panelClassName={styles.modelPanel}
      trigger={<><span title={displayedModel}>{displayedModel}</span><Icon name="chevronDown" size="sm" /></>}>
      {effortControl && <>{effortControl}{models.available && <MenuSeparator />}</>}
      {models.options.length > 0 && !models.readOnly ? (
        <>
          <MenuSearch value={modelQuery} onChange={setModelQuery} label={labels.searchModels} placeholder={labels.searchModels} />
          <MenuSeparator />
          {visibleModels.map(option => (
            <MenuItem key={option.id} checked={option.id === models.selectedId} disabled={models.loading} keepOpen
              title={`${option.modelId} · ${option.accountLabel}`}
              onClick={() => { void models.select(option.id); }}>
              <span className={styles.optionName}>{option.name}</span>
              <span className={styles.optionAccount}>{option.accountLabel}</span>
            </MenuItem>
          ))}
          {!visibleModels.length && <div className={styles.menuStatus}>{labels.noModelsFound}</div>}
        </>
      ) : models.available && !models.loading && !models.error && (
        <div className={styles.menuStatus}>{models.readOnly ? labels.readOnlyModel : labels.noModels}</div>
      )}
      {models.loading && <div className={styles.menuStatus} role="status">{labels.loadingModels}</div>}
      {models.error && <div className={styles.menuStatus} role="alert">{models.error}</div>}
    </Menu>
  ) : modelProfile ? <span className={styles.modelChip}>{modelProfile}</span> : null;

  return (
    <>
      {!newChat && <div className={styles.scrollRegion} ref={scrollRegion} onScroll={trackScroll}>
        <div className={styles.timeline}>
          {projection
            ? <UiSessionTimeline projection={projection} activated={activated} theme={theme} rawMode={rawMode} respondInteraction={onRespondInteraction} workspace={activeWorkspace}
                openFile={openPanel ? (path, line) => openPanel("builtin.files", { path, line }) : undefined} />
            : <EmptyState className={styles.empty}>{zh ? "没有活动会话" : "No active session"}</EmptyState>}
          <SubagentTasks tasks={subagents} chinese={zh} openSession={onSelectSession} />
        </div>
      </div>}
      {(onSend || newChat) && (
        <div className={newChat ? styles.newChatDock : styles.composerDock}>
          <div className={styles.composerWidth}>
            {permissionSession && approvals.length > 0 && <div className={styles.approvalDock}>
              {approvals.map(trap => <SessionApproval key={trap.trap_id} trap={trap} session={permissionSession} zh={zh} />)}
            </div>}
            {effortError && effortError.actorId === projection?.actorId
              && <div className={styles.menuStatus} role="alert">{effortError.message}</div>}
            {(attachmentError?.scope === attachmentScope || attachmentDraft?.error) && <p role="alert">
              {attachmentError?.scope === attachmentScope ? attachmentError.message : attachmentDraft?.error}
            </p>}
            {attach && <input ref={picker} type="file" accept={attachmentAccept} multiple hidden
              aria-label={zh ? "选择附件" : "Select attachments"} onChange={event => {
                attach([...(event.currentTarget.files ?? [])]);
                event.currentTarget.value = "";
              }} />}
            <CodingComposer attachments={<DraftAttachments drafts={drafts} disabled={sending || newChat?.pending} remove={key => {
                draftPort?.remove(attachmentScope, key);
                setAttachmentError(undefined);
              }} />} hasAttachments={drafts.length > 0} onAttachFiles={attach} cardRef={setComposerCard} value={newChat ? newDraft : draft} onChange={newChat ? setNewDraft : setDraft} expanded={expanded}
              disabled={newChat?.pending || sending}
              label={zh ? "消息输入" : "Message input"}
              placeholder={expanded ? labels.composerFirst : running ? labels.composerSteer : labels.composerContinue}
              submitLabel={running && onSteer ? (zh ? "补充指令" : "Steer") : (zh ? "发送" : "Send")}
              stopLabel={zh ? "停止" : "Stop"}
              onStop={running && onCancel ? () => void onCancel() : undefined}
              above={newChat || atBottom ? undefined : (
                <IconButton icon="arrowDown" label={labels.scrollToBottom} onClick={scrollToBottom} />
              )}
              leading={(
                <Menu label={labels.addContext} icon="plus" placement="top-start" anchor={composerCard}
                  panelClassName={styles.contextPanel}>
                  <MenuSearch value={addQuery} onChange={setAddQuery} label={labels.searchContext}
                    placeholder={labels.searchContext} />
                  <MenuSeparator />
                  {attach && <MenuItem icon="attach" disabled={sending || newChat?.pending} onClick={() => picker.current?.click()}>
                    {zh ? "添加附件" : "Add attachments"}
                  </MenuItem>}
                  {contextActions.map(action => (
                    <MenuItem key={action.id} icon={action.icon} onClick={action.run}>{action.label}</MenuItem>
                  ))}
                  {contextActions.length === 0 && <div className={styles.menuStatus}>{labels.noCommands}</div>}
                </Menu>
              )}
              trailing={modelSelector}
              context={newChat ? undefined : context}
              meta={meta}
              footer={newChat?.selectors ?? (expanded ? meta : undefined)}
              onSubmit={(text) => {
                if (submitPending.current) return;
                submitPending.current = true;
                setSending(true);
                setAttachmentError(undefined);
                void Promise.resolve().then(async () => {
                  if (newChat) {
                    if (!await newChat.submit(text, drafts.length ? drafts : undefined)) return;
                    setNewDraft("");
                  } else {
                    const send = running && onSteer ? onSteer : onSend;
                    if (!send) return;
                    if (drafts.length) await send(text, drafts); else await send(text);
                    if (activeScope.current === attachmentScope) setDraft("");
                  }
                  for (const draft of drafts) draftPort?.remove(attachmentScope, draft.key);
                }).catch(error => setAttachmentError({ scope: attachmentScope, message: error instanceof Error ? error.message : String(error) }))
                  .finally(() => { submitPending.current = false; setSending(false); });
              }} />
          </div>
        </div>
      )}
    </>
  );
}
