import { blockedMcpServers, CODING_SET_MCP_ACCESS } from "../../../protocol.js";
import { ComposerCard, ComposerCardStack } from "@duya/ui";
import { MarkdownView } from "@duya/ui/agent";
import {hasSessionCallGrant, EMPTY_MENTION_DRAFT, parseComposerCommand, type MentionDraft, type MentionSource} from "@duya/plugin/session";
import {CodingMcpServices,CodingMentionSources} from "../../workbench/mention-sources";
import { attachmentAccept, CodingAttachmentDrafts, CodingAttachments, ConversationQuoteTarget, DraftAttachments } from "../../coding-attachments";
import React, { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button, Icon, IconButton, Menu, MenuItem, MenuSearch, MenuSectionLabel, MenuSeparator, MenuSubmenu } from "@duya/ui/primitives";
import { EmptyState } from "@duya/ui/workspace";
import { blockedMcpServers, CODING_SET_MCP_ACCESS, getAgentCommands, getReasoningEffort, getSessionModelProfile, isSessionRunning, readPlanReview } from "../../../presentation/index.js";
import { BACKGROUND_TASKS_PANEL } from "../../extensions/panel-ids";
import { projectSubagentTasks } from "../../../presentation/subagents.js";
import type { UiShellRenderProps } from "../../extensions/types";
import { useUiLocale } from "../../workbench/runtime/locale";
import { shellMessages } from "../../workbench/messages";
import { useModelCatalog, type ModelOption, type ThinkingLevel } from "../../workbench/runtime/models";
import { SessionApproval, SessionPermissionMenu } from "./session-permissions";
import { PinnedConversationMessages } from "../conversation";
import { CodingComposer } from "./coding-composer";
import styles from "./conversation-stage.module.css";
import { ContextUsageMenu, McpInventoryContext } from "../../workbench/context-usage";
import { UiComposerInteractions, UiSessionTimeline } from "../../workbench/runtime/activation";
import { SessionBranchContext } from "../../workbench/runtime/session-branch";
import { useConversationScroll } from "./use-conversation-scroll";

/** The default central view is replaceable independently of the shell layout. */
export function SessionStage({
  projection, sessions, registry, markdown, theme, rawMode, workspaceMeta, newChat, permissionSession, composerCommands, onSetModelProfile, onSetThinkingLevel, onLoadOlderEntries, onApprovePlan, onRunAgentCommand, onSend, onSteer, onCancel, onCreateSession, onChooseWorkspace, onRespondInteraction, openPanel,
}: UiShellRenderProps) {
  const [startInPlan, setStartInPlan] = useState(false);
  const [sendingApproval, setSendingApproval] = useState(false);
  const composerInput = useRef<HTMLDivElement>(null);
  const drafting = Boolean(newChat);
  useEffect(() => { if (!drafting) setStartInPlan(false); }, [drafting]);
  const planReview = useMemo(() => readPlanReview(projection?.entries ?? []), [projection?.entries]);
  const planDraft = planReview.active ? planReview.draft : undefined;
  const [draftsByScope,setDraftsByScope]=useState<Record<string,MentionDraft>>({});
  const oldMcpInventory = useContext(McpInventoryContext);
  const mcpServices=useContext(CodingMcpServices);
  const loadMcpInventory=useMemo(()=>mcpServices?.list??(oldMcpInventory?async()=>
    (await oldMcpInventory()).map(row=>({...row,mounted:true})):undefined),[mcpServices?.list,oldMcpInventory]);
  const [loadedMcp, setMcpInventory] = useState<readonly import("@duya/ui").HostMcpService[]>([]);
  const [revision, refreshApps] = React.useReducer((value: number) => value + 1, 0);
  const mcpInventory = useMemo(() => {
    const blocked = blockedMcpServers(drafting ? undefined : projection?.permissionState);
    return loadedMcp.map(item => ({ ...item, sessionDisabled: blocked.includes(item.id) }));
  }, [loadedMcp, drafting, projection?.permissionState]);
  const activeWorkspace = sessions?.find(session => session.actorId === projection?.actorId)?.workspace ?? null;
  useEffect(() => {
    if (drafting || !activeWorkspace || !mcpServices?.prepare) return;
    let active = true;
    void mcpServices.prepare(activeWorkspace).then(id => {
      if (active && id) refreshApps();
    }, () => { if (active) setMcpError(true); });
    return () => { active = false; };
  }, [drafting, activeWorkspace, mcpServices?.prepare]);
  const [mcpLoading, setMcpLoading] = useState(false);
  const [mcpError, setMcpError] = useState(false);
  useEffect(() => {
    if (!loadMcpInventory) return;
    let active = true;
    setMcpInventory([]);
    setMcpLoading(true);
    setMcpError(false);
    const read = drafting ? undefined : permissionSession?.readGrantPolicies;
    void Promise.all([loadMcpInventory(), read?.()]).then(([servers, snapshot]) => {
      if (!active) return;
      setMcpInventory(servers.map((server: import("@duya/ui").HostMcpService) => {
        if (!snapshot || !server.mounted || !server.resources?.length) return server;
        const allowed = server.resources.some(path => hasSessionCallGrant(snapshot.grants, path));
        return { ...server, unavailable: !allowed };
      }));
    }).catch(() => {
      if (active) setMcpError(true);
    }).finally(() => {
      if (active) setMcpLoading(false);
    });
    return () => { active = false; };
  }, [loadMcpInventory, revision, drafting, permissionSession?.actorId, permissionSession?.readGrantPolicies]);
  const [modelQuery, setModelQuery] = useState("");
  const [modelError, setModelError] = useState<{ scope: string; message: string }>();
  const modelOperation = useRef(false);
  const [modelBusy, setModelBusy] = useState(false);
  const locale = useUiLocale();
  const zh = locale.toLowerCase().startsWith("zh");
  const labels = shellMessages(zh ? "zh" : "en");
  const attachmentPort = useContext(CodingAttachments);
  const picker = useRef<HTMLInputElement>(null);
  const attachmentScope = newChat ? "new" : projection?.actorId ?? "none";
  const seed = newChat?.initialDraft;
  const scope=newChat?(seed ? `launch:${seed.id}` : `new:${newChat.mentionScope??""}`):attachmentScope;
  const draft=draftsByScope[scope]??(seed ? { text: seed.text, mentions: [] } : EMPTY_MENTION_DRAFT);
  const setDraft=(next:MentionDraft)=>setDraftsByScope(current=>({...current,[scope]:next}));
  const branchActions = useContext(SessionBranchContext);
  const lastRestoredDraftSeq = useRef(0);
  useEffect(() => {
    const restored = branchActions?.restoredDraft;
    if (newChat || !restored || !projection || restored.actorId !== projection.actorId ||
        restored.seq <= lastRestoredDraftSeq.current) return;
    lastRestoredDraftSeq.current = restored.seq;
    setDraftsByScope(current => ({ ...current, [scope]: { text: restored.text, mentions: [] } }));
    const focusComposer = () => composerInput.current?.querySelector<HTMLTextAreaElement>('textarea:not([aria-hidden="true"])')?.focus({ preventScroll: true });
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(focusComposer);
    else focusComposer();
  }, [branchActions?.restoredDraft, newChat, projection, scope]);
  const getSources=useContext(CodingMentionSources);
  const projectActorId=newChat?null:projection?.actorId??null;
  const sources=useMemo<readonly MentionSource[]>(()=>[
    ...getSources(projectActorId),...(registry.getMentionSources?.(projectActorId)??[]),
    ...(mcpInventory.length?[{id:"coding.mcp",async search(query:string){
      return mcpInventory.filter(item=>item.mounted&&!item.unavailable&&!item.sessionDisabled&&item.enabled!==false&&((item.displayName??"")+" "+item.id).toLowerCase().includes(query.toLowerCase()))
        .map(item=>({label:item.displayName??item.id,target:{kind:"mcp_server",id:item.id},source:"MCP",
          detail:zh?`${item.toolNames.length} 个已注册工具`:`${item.toolNames.length} registered tools`}));
    }}]:[]),
  ],[getSources,projectActorId,registry,mcpInventory,zh]);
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
  const modelProfile = projection ? getSessionModelProfile(projection) : undefined;
  const selection = newChat ? models.recentOption : modelProfile ? models.optionForProfile(modelProfile) : undefined;
  const currentEffort = newChat ? models.recentEffort : projection ? getReasoningEffort(projection) : "default";
  const effortLabels: Record<string, string> = zh
    ? { default: "模型推荐", low: "低", medium: "中", high: "高", xhigh: "极高" }
    : { default: "Model-recommended", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high" };
  const modelScope = newChat ? "new" : projection?.actorId ?? "";
  const modelErrorText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);
  const editModel = async (action: () => Promise<void>) => {
    if (modelOperation.current || submitPending.current || running) return;
    modelOperation.current = true;
    setModelBusy(true);
    setModelError(undefined);
    try { await action(); }
    catch (cause) { setModelError({ scope: modelScope, message: modelErrorText(cause) }); }
    finally { modelOperation.current = false; setModelBusy(false); }
  };
  const pickModel = (option: ModelOption, level: ThinkingLevel = "default") => {
    const sameRoute = option.id === selection?.id;
    if (sameRoute && level === currentEffort) return;
    void editModel(async () => {
      if (!newChat) {
        if (!sameRoute) {
          if (!onSetModelProfile) return;
          await onSetModelProfile(await models.activate(option));
        }
        if ((!sameRoute || level !== currentEffort) && onSetThinkingLevel) await onSetThinkingLevel(level);
      }
      models.remember(option, level);
    });
  };
  const publishedEffort = !newChat && projection && onRunAgentCommand
    ? getAgentCommands(projection).find(command => command.name === "effort") : undefined;
  const legacyEfforts = !models.available
    ? (publishedEffort?.choices ?? []).map(choice => choice.value).filter((level): level is ThinkingLevel => Object.hasOwn(effortLabels, level)) : [];
  const legacyEffortControl = legacyEfforts.length > 1 && onRunAgentCommand ? (
    <MenuSubmenu label={labels.reasoningEffort} value={effortLabels[currentEffort] ?? currentEffort} disabled={running || modelBusy || sending} placement="left-start">
      {legacyEfforts.map(level => <MenuItem key={level} checked={level === currentEffort}
        onClick={() => void editModel(() => onRunAgentCommand("effort", level))}>{effortLabels[level]}</MenuItem>)}
    </MenuSubmenu>
  ) : null;
  const activated = useMemo(() => ({
    registry, shell: null, markdown,
  }), [registry, markdown]);
  const firstMessage = Boolean(newChat) || !projection || projection.entries.length === 0;
  const expanded = !newChat && firstMessage;

  const { scrollRegion, timeline, atBottom, trackScroll, scrollToBottom } =
    useConversationScroll(attachmentScope, projection);

  const firstOutput = useRef<{ start: number; actorId?: string } | null>(null);
  useLayoutEffect(() => {
    const pending = firstOutput.current;
    if (!pending || !projection || newChat) return;
    if (pending.actorId && pending.actorId !== projection.actorId) {
      firstOutput.current = null;
      return;
    }
    pending.actorId = projection.actorId;
    // Measure the DOM commit, excluding the user's echo and the startup indicator.
    const output = timeline.current?.querySelector(
      '[data-duya-ephemeral="model"], [data-duya-tool-run], [data-duya-entry="conversation.assistant_turn"]',
    );
    if (output?.textContent?.trim()) {
      firstOutput.current = null;
      const name = "duya.coding.submit-to-first-output-dom";
      performance.clearMeasures?.(name);
      performance.measure?.(name, { start: pending.start });
    } else if (projection.status === "FAILED" || projection.status === "TERMINATED") {
      firstOutput.current = null;
    }
  }, [newChat, projection, sending, timeline]);

  const historyAnchor = useRef<{ actorId: string; firstId: string; height: number } | undefined>(undefined);
  const historyRequest = useRef<{ actorId: string; firstId: string; pending: boolean } | undefined>(undefined);
  const previousHistoryScroll = useRef<{ actorId: string; top: number } | undefined>(undefined);
  const [historyState, setHistoryState] = useState<{ actorId: string; loading: boolean; failed: boolean }>();
  const historyActorId = projection?.actorId;
  const oldestEntryId = projection?.entries[0]?.entry_id;
  const hasOlderHistory = Boolean(projection?.hasOlderEntries && onLoadOlderEntries);
  useLayoutEffect(() => {
    const anchor = historyAnchor.current;
    if (!anchor || historyActorId !== anchor.actorId || oldestEntryId === anchor.firstId) return;
    historyAnchor.current = undefined;
    const viewport = scrollRegion.current;
    if (viewport) {
      viewport.scrollTop += viewport.scrollHeight - anchor.height;
      previousHistoryScroll.current = { actorId: anchor.actorId, top: viewport.scrollTop };
      trackScroll();
    }
  }, [oldestEntryId, historyActorId, scrollRegion, trackScroll]);
  const activeHistory = historyState?.actorId === historyActorId ? historyState : undefined;
  const loadHistory = async (explicit = false) => {
    const actorId = historyActorId;
    const viewport = scrollRegion.current;
    if (!hasOlderHistory || !onLoadOlderEntries || !actorId || !viewport || !oldestEntryId) return;
    const previous = historyRequest.current;
    if (previous?.actorId === actorId && (previous.pending || (!explicit && previous.firstId === oldestEntryId))) return;
    const request = { actorId, firstId: oldestEntryId, pending: true };
    historyRequest.current = request;
    const anchor = { actorId, firstId: oldestEntryId, height: viewport.scrollHeight };
    historyAnchor.current = anchor;
    setHistoryState({ actorId, loading: true, failed: false });
    try {
      await onLoadOlderEntries();
      if (historyRequest.current === request) setHistoryState(undefined);
    } catch {
      if (historyAnchor.current === anchor) historyAnchor.current = undefined;
      if (historyRequest.current === request) setHistoryState({ actorId, loading: false, failed: true });
    } finally {
      request.pending = false;
    }
  };

  const onHistoryScroll = (event: React.UIEvent<HTMLDivElement>) => {
    trackScroll();
    if (!historyActorId) return;
    const viewport = event.currentTarget;
    const top = viewport.scrollTop;
    const previous = previousHistoryScroll.current;
    const lastTop = previous?.actorId === historyActorId ? previous.top : viewport.scrollHeight - viewport.clientHeight;
    previousHistoryScroll.current = { actorId: historyActorId, top };
    if (top <= 96 && top < lastTop) void loadHistory();
  };

  const agentCommands=projection&&onRunAgentCommand&&!running
    ? getAgentCommands(projection).filter(command=>!command.clientAction) : [];
  const draftCommands: NonNullable<UiShellRenderProps["composerCommands"]> = newChat ? [{
    name: "plan",
    description: zh ? "先规划，不修改项目" : "Plan before making changes",
    argument: "[off]",
    async run(argument) {
      if (argument && argument !== "off") throw new Error("Usage: /plan [off]");
      setStartInPlan(argument !== "off");
    },
  }] : [];
  const shellCommands=[...draftCommands,...(composerCommands??[])].filter((item,index,all)=>
    all.findIndex(other=>other.name===item.name)===index && !agentCommands.some(command=>command.name===item.name));
  const commands=[...agentCommands.map(command=>({name:command.name,
    description:command.description??"",source:"Harness"})),...shellCommands];

  const runCommand=async(text:string)=>{
    const invocation=parseComposerCommand(text);
    if(!invocation) return false;
    const command=agentCommands.find(item=>item.name===invocation.name||item.aliases?.includes(invocation.name));
    if(command&&onRunAgentCommand){
      if (command.name === "effort" && invocation.argument && onSetThinkingLevel && selection) {
        const level = invocation.argument as ThinkingLevel;
        if (!selection.levels.includes(level)) throw new Error(zh ? "当前模型不支持这个思考等级。" : "The current model does not support this thinking level.");
        await onSetThinkingLevel(level);
        if (selection) models.remember(selection, level);
      } else await onRunAgentCommand(command.name,invocation.argument);
      return true;
    }
    const local=shellCommands.find(item=>item.name===invocation.name);
    if(local){
      if(local.argument?.startsWith("<")&&!invocation.argument)throw new Error(`Expected ${local.argument}`);
      if(!local.argument&&invocation.argument)throw new Error(zh?"此命令不接收参数。":"This command does not accept arguments.");
      await local.run(invocation.argument);return true;
    }
    return false;
  };

  const submitDraft=({text,mentions}:MentionDraft)=>{
    if (submitPending.current || modelOperation.current) return;
    const submittedAt = performance.now();
    firstOutput.current = null;
    submitPending.current=true;
    setSending(true);
    setAttachmentError(undefined);
    void Promise.resolve().then(async()=>{
      if(!mentions.length&&parseComposerCommand(text)){
        if(drafts.length)throw new Error(zh?"请先移除附件再执行命令。":"Remove attachments before running a command.");
        if(!await runCommand(text)) throw new Error(zh?"此命令未注册或当前不可用。":"This command is not registered or currently available.");
        setDraft(EMPTY_MENTION_DRAFT);return;
      }
      if(newChat){
        let model: import("../../workbench/runtime/models").NewSessionModel | undefined;
        if (models.canActivate) {
          if (models.loading) throw new Error(zh ? "正在读取模型目录，请稍候。" : "Loading model options. Try again in a moment.");
          if (!selection) throw new Error(zh ? "请先选择一个可用模型。" : "Choose an available model before sending.");
          model = { profileId: await models.activate(selection), effort: models.recentEffort };
        }
        const plan = startInPlan ? { action: "start" as const } : undefined;
        if (!await newChat.submit(text, drafts.length ? drafts : undefined, mentions.length ? mentions : undefined, model, plan)) return;
        firstOutput.current = { start: submittedAt };
      }else{
        if (models.canActivate && modelProfile?.startsWith("catalog-")) {
          if (models.loading) throw new Error(zh ? "正在读取模型目录，请稍候。" : "Loading model options. Try again in a moment.");
          if (!selection) throw new Error(zh ? "当前会话的模型已不可用，请选择其他模型。" : "This session’s model is unavailable. Choose a model before sending.");
          // Model profile selection survives a Kernel restart, its provider mount
          // does not. Restore only this exact binding before delivering input.
          await models.activate(selection, modelProfile);
        }
        const send=running&&onSteer?onSteer:onSend;
        if(!send)return;
        if(mentions.length)await send(text,drafts.length?drafts:undefined,mentions);
        else if(drafts.length)await send(text,drafts);
        else await send(text);
        if (selection && !running && selection.levels.includes(currentEffort as ThinkingLevel)) {
          models.remember(selection, currentEffort as ThinkingLevel);
        }
      }
      setDraft(EMPTY_MENTION_DRAFT);
      for(const item of drafts)draftPort?.remove(attachmentScope,item.key);
    }).catch(error=>setAttachmentError({scope:attachmentScope,message:error instanceof Error?error.message:String(error)}))
      .finally(()=>{submitPending.current=false;setSending(false);});
  };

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
  const childNames = approvals.some(trap=>trap.actor_id !== projection?.actorId) && projection
    ? new Map(projectSubagentTasks(projection).map(task=>[task.actorId,task.name])) : undefined;
  const meta = (
    <>
      {workspaceMeta?.branch ? <span><Icon name="branch" size="sm" />{workspaceMeta.branch}</span> : null}
      {workspaceMeta?.environment ? <span>{workspaceMeta.environment}</span> : null}
      {(permissionSession || projection) && <span className={styles.sessionControls}>
        {permissionSession && <SessionPermissionMenu key={`permissions:${permissionSession.actorId}`} session={permissionSession} projection={projection} zh={zh} />}
        {projection && <ContextUsageMenu key={`context:${projection.actorId}`} projection={projection} locale={locale} onRun={onRunAgentCommand} />}
      </span>}
    </>
  );

  const displayedModel = selection?.name ?? (!newChat && modelProfile && modelProfile !== "default" ? modelProfile : labels.model);
  const modelNeedle = modelQuery.trim().toLowerCase();
  const visibleModels = models.options.filter(option => `${option.name} ${option.modelId} ${option.accountLabel}`.toLowerCase().includes(modelNeedle));
  const nameCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const option of models.options) {
      counts.set(option.name, (counts.get(option.name) ?? 0) + 1);
      const accountKey = JSON.stringify([option.name, option.accountLabel]);
      counts.set(accountKey, (counts.get(accountKey) ?? 0) + 1);
    }
    return counts;
  }, [models.options]);
  const canPick = models.canActivate && Boolean(newChat || onSetModelProfile);
  const canSetEffort = Boolean(newChat || onSetThinkingLevel);
  const busyPicker = models.loading || modelBusy || sending || running;
  const modelSelector = models.available || legacyEffortControl ? (
    <Menu label={labels.model} placement="top-end"
      onOpenChange={open => { if (open && models.available) { setModelQuery(""); models.refresh(); } }}
      triggerClassName={`duya-menu-trigger ${styles.modelTrigger}`}
      panelClassName={styles.modelPanel}
      trigger={<><span title={displayedModel}>{displayedModel}</span><Icon name="chevronDown" size="sm" /></>}>
      {legacyEffortControl}
      {models.options.length > 0 && canPick ? <>
        <MenuSearch value={modelQuery} onChange={setModelQuery} label={labels.searchModels}
          placeholder={labels.searchModels} showIcon className="duya-composer-palette-header" />
        <MenuSeparator />
        <div className="duya-composer-palette-body" data-duya-model-options>
          {visibleModels.map(option => {
            const selected = option.id === selection?.id;
            const duplicate = (nameCounts.get(option.name) ?? 0) > 1;
            const sameAccountLabel = (nameCounts.get(JSON.stringify([option.name, option.accountLabel])) ?? 0) > 1;
            const label = duplicate ? `${option.name} · ${sameAccountLabel ? option.modelId : option.accountLabel}` : option.name;
            const title = `${option.modelId} · ${option.accountLabel}`;
            if (!canSetEffort || option.levels.length < 2) {
              return <MenuItem key={option.id} checked={selected} disabled={busyPicker} title={title}
                onClick={() => pickModel(option)}>{label}</MenuItem>;
            }
            return <MenuSubmenu key={option.id} label={label} title={title} selected={selected} disabled={busyPicker}
              value={selected && currentEffort !== "default" ? effortLabels[currentEffort] : undefined} placement="left-start">
              {option.contextWindow && <>
                <MenuSectionLabel>{zh ? "上下文窗口" : "Context window"}</MenuSectionLabel>
                <MenuSectionLabel>{new Intl.NumberFormat(zh ? "zh-CN" : "en-US").format(option.contextWindow)} tokens</MenuSectionLabel>
                <MenuSeparator />
              </>}
              <MenuSectionLabel>{labels.reasoningEffort}</MenuSectionLabel>
              {option.levels.map(level => <MenuItem key={level} checked={selected && level === currentEffort}
                disabled={busyPicker} onClick={() => pickModel(option, level)}>{effortLabels[level]}</MenuItem>)}
            </MenuSubmenu>;
          })}
          {!visibleModels.length && <div className={styles.menuStatus}>{labels.noModelsFound}</div>}
        </div>
      </> : models.available && !models.loading && !models.error && <div className={styles.menuStatus}>
        {!models.canActivate ? labels.readOnlyModel : labels.noModels}</div>}
      {models.loading && !models.options.length && <div className={styles.menuStatus} role="status">{labels.loadingModels}</div>}
      {models.error && <div className={styles.menuStatus} role="alert">{models.error}</div>}
      {newChat && models.recent && !models.loading && !selection && <div className={styles.menuStatus}>
        {zh ? "上次使用的模型不可用，请重新选择。" : "The last-used model is unavailable. Select another model."}</div>}
      {newChat && models.recent && selection && models.recentEffort !== models.recent.effort && <div className={styles.menuStatus}>
        {zh ? "上次的思考等级不受支持，此次使用模型推荐等级。" : "The previous thinking level is unsupported. This draft uses the model’s recommended level."}</div>}
    </Menu>
  ) : modelProfile ? <span className={styles.modelChip}>{modelProfile}</span> : null;

  const interactionsInComposer = !newChat && Boolean(onSend);
  const hasQuestions = Boolean(projection?.pendingInteraction || projection?.backgroundInteraction);
  const composerOverlaps = !newChat && !firstMessage && Boolean(onSend)
    && !planReview.active && !approvals.length && !hasQuestions && modelError?.scope !== modelScope
    && attachmentError?.scope !== attachmentScope && !attachmentDraft?.error;
  const working = running && projection?.turnStatus !== "waiting_for_approval" && projection?.turnStatus !== "waiting_for_interaction";
  return (
    <>
      {!newChat && <div className={styles.conversationViewport} data-duya-composer-overlap={composerOverlaps || undefined} data-duya-working={working || undefined}>
        <div className={styles.scrollRegion} data-duya-conversation-scroll ref={scrollRegion} onScroll={onHistoryScroll}
          onWheel={event => {
            // Already flush with the top (including a page shorter than the viewport).
            if (!event.ctrlKey && event.deltaY < 0 && event.currentTarget.scrollTop <= 0) void loadHistory();
          }}>
          <div className={styles.timeline} ref={timeline}>
            {hasOlderHistory && <div className={styles.olderHistory}>
              {activeHistory?.loading ? <span role="status">{zh ? "正在加载更早的消息…" : "Loading earlier messages…"}</span>
                : <button type="button" className={styles.olderHistoryText} data-retry={activeHistory?.failed || undefined}
                    onClick={() => void loadHistory(true)}>
                    {activeHistory?.failed ? (zh ? "加载失败，点此重试" : "Could not load. Try again.")
                      : (zh ? "加载更早的消息" : "Load earlier messages")}
                  </button>}
            </div>}
            {projection
              ? <ConversationQuoteTarget.Provider value={onSend ? {
                  scope: attachmentScope,
                  disabled: sending || modelBusy,
                  focus: () => composerInput.current?.querySelector<HTMLTextAreaElement>('textarea:not([aria-hidden="true"])')?.focus({ preventScroll: true }),
                } : undefined}>
                {!rawMode && <PinnedConversationMessages entries={projection.entries} />}
                <UiSessionTimeline projection={projection} activated={activated} theme={theme} rawMode={rawMode} respondInteraction={onRespondInteraction} interactionsInComposer={interactionsInComposer} workspace={activeWorkspace} readMcpCallTargets={permissionSession?.readMcpCallTargets}
                  openSubagent={openPanel ? actorId => openPanel(BACKGROUND_TASKS_PANEL, { actorId }) : undefined}
                  openFile={openPanel ? (path, line) => openPanel("builtin.files", { path, line }) : undefined} />
              </ConversationQuoteTarget.Provider>
              : <EmptyState className={styles.empty}>{zh ? "没有活动会话" : "No active session"}</EmptyState>}
          </div>
        </div>
        {(!atBottom || working) && <div className={styles.scrollToBottom} data-variant={atBottom ? "working" : undefined}>
          {!atBottom
            ? <IconButton icon="arrowDown" label={labels.scrollToBottom} onClick={scrollToBottom} />
            : <span className={styles.workingDots} role="status" aria-label={labels.statusRunning}>
                <i aria-hidden="true" /><i aria-hidden="true" /><i aria-hidden="true" />
              </span>}
        </div>}
      </div>}
      {(onSend || newChat) && (
        <div className={newChat ? styles.newChatDock : styles.composerDock} data-duya-composer-overlap={composerOverlaps || undefined}>
          <div className={styles.composerWidth} ref={composerInput}>
            {newChat && <h1 className={styles.newChatHeading}>
              {sending ? <span className={styles.workingDots} role="status" aria-label={zh ? "正在启动会话" : "Starting session"}>
                <i aria-hidden="true" /><i aria-hidden="true" /><i aria-hidden="true" />
              </span> : zh ? "想做点什么？" : "What would you like to do?"}
            </h1>}
            {modelError?.scope === modelScope && <div className={styles.menuStatus} role="alert">{modelError.message}</div>}
            {(attachmentError?.scope === attachmentScope || attachmentDraft?.error) && <p role="alert">
              {attachmentError?.scope === attachmentScope ? attachmentError.message : attachmentDraft?.error}
            </p>}
            {attach && <input ref={picker} type="file" accept={attachmentAccept} multiple hidden
              aria-label={zh ? "选择附件" : "Select attachments"} onChange={event => {
                attach([...(event.currentTarget.files ?? [])]);
                event.currentTarget.value = "";
              }} />}
            {newChat?.notice}
            {!newChat && <ComposerCardStack key={`requests:${scope}`} data-duya-composer-cards>
              {permissionSession && approvals.map(trap => <SessionApproval key={trap.trap_id} trap={trap} session={permissionSession} zh={zh} subagentName={childNames?.get(trap.actor_id)} />)}
              {projection && hasQuestions && <UiComposerInteractions projection={projection} activated={activated} theme={theme}
                rawMode={rawMode} respondInteraction={onRespondInteraction} />}
              {planReview.active && <ComposerCard aria-label={zh ? "计划审阅" : "Plan review"}>
                <strong className="duya-composer-card-title">{zh ? "规划模式" : "Plan mode"}</strong>
                {planDraft && <>
                  <div className={styles.planBody}><MarkdownView source={planDraft.markdown} inert /></div>
                  <div className="duya-composer-card-actions">
                    <Button className="duya-composer-card-action" tone="quiet" type="button" onClick={() => {
                      composerInput.current?.querySelector<HTMLElement>('textarea, [contenteditable="true"]')?.focus();
                    }}>{zh ? "继续修改" : "Refine plan"}</Button>
                    {onApprovePlan && <Button className="duya-composer-card-action" tone="primary" type="button" disabled={running || sendingApproval}
                      onClick={() => {
                        setSendingApproval(true);
                        void onApprovePlan(planDraft.revision).catch(error => setAttachmentError({
                          scope: attachmentScope, message: error instanceof Error ? error.message : String(error),
                        })).finally(() => setSendingApproval(false));
                      }}>{zh ? "开始实施" : "Start implementation"}</Button>}
                  </div>
                </>}
              </ComposerCard>}
            </ComposerCardStack>}
            <CodingComposer key={scope} attachments={<DraftAttachments key={attachmentScope} drafts={drafts} replaceText={(key, text) => draftPort?.replaceText(attachmentScope, key, text)} disabled={sending || newChat?.pending} remove={key => {
                draftPort?.remove(attachmentScope, key);
                setAttachmentError(undefined);
              }} />} hasAttachments={drafts.length > 0} onAttachFiles={attach} value={draft.text} onChange={text=>setDraft({text,mentions:[]})} expanded={expanded}
              structured={{draft,onChange:setDraft,onSubmit:submitDraft,sources,commands,zh,selectCommand(name,fromMenu) {
                const row=agentCommands.find(command=>command.name===name);
                if(row?.argument||shellCommands.find(item=>item.name===name)?.argument){
                  if(fromMenu&&draft.text.trim())setAttachmentError({scope:attachmentScope,
                    message:zh?"请先发送或清空当前草稿，再填写命令参数。":"Send or clear the draft before filling in command arguments."});
                  return `/${name} `;
                }
                if(fromMenu)void runCommand(`/${name}`).catch(error=>setAttachmentError({scope:attachmentScope,
                  message:error instanceof Error?error.message:String(error)}));
                else submitDraft({text:`/${name}`,mentions:[]});
              }}}
              disabled={newChat?.pending || sending || modelBusy}
              submitDisabled={newChat?.blocked}
              label={zh ? "消息输入" : "Message input"}
              placeholder={firstMessage?(startInPlan?(zh?"规划模式：描述你要规划的任务…":"Plan mode: describe what to plan…")
                :(zh?"描述你想做什么…":"Describe what you want to do…"))
                :running?labels.composerSteer:labels.composerContinue}
              submitLabel={running && onSteer ? (zh ? "补充指令" : "Steer") : (zh ? "发送" : "Send")}
              stopLabel={zh ? "停止" : "Stop"}
              onStop={running && onCancel ? () => void onCancel() : undefined}
              contextMenu={{theme,attach:attach?()=>picker.current?.click():undefined,
                mcp:loadMcpInventory?{services:mcpInventory,refresh:refreshApps,
                  attach:!drafting && permissionSession && mcpServices?.attach ? server => {
                    void mcpServices.attach!(permissionSession.actorId, server).then(refreshApps, () => setMcpError(true));
                  } : undefined,
                  toggle:!drafting && permissionSession?.send ? (server,enabled) => {
                    void permissionSession.send({ kind: CODING_SET_MCP_ACCESS, server, enabled }).catch(() => setMcpError(true));
                  } : undefined,loading:mcpLoading,failed:mcpError,manage:mcpServices?.manage}:undefined}}
              trailing={modelSelector}
              context={newChat ? undefined : context}
              footer={newChat ? newChat.selectors : meta}
              onSubmit={text=>submitDraft({text,mentions:[]})} />
          </div>
        </div>
      )}
    </>
  );
}
