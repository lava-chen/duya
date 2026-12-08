import {EMPTY_MENTION_DRAFT, parseComposerCommand, type MentionDraft, type MentionSource} from "@duya/plugin/session";
import {CodingMcpServices,CodingMentionSources} from "../../workbench/mention-sources";
import { attachmentAccept, CodingAttachmentDrafts, CodingAttachments, DraftAttachments } from "../../coding-attachments";
import React, { useContext, useEffect, useMemo, useRef, useState } from "react";
import { Icon, IconButton, Menu, MenuItem, MenuSearch, MenuSeparator, MenuSubmenu } from "@duya/ui/primitives";
import { EmptyState } from "@duya/ui/workspace";
import { getAgentCommands, getReasoningEffort, isSessionRunning } from "../../../presentation/index.js";
import type { UiShellRenderProps } from "../../extensions/types";
import { useUiLocale } from "../../workbench/runtime/locale";
import { shellMessages } from "../../workbench/messages";
import { useModelCatalog } from "../../workbench/runtime/models";
import { SessionApproval, SessionPermissionMenu } from "./session-permissions";
import { CodingComposer } from "./coding-composer";
import styles from "./conversation-stage.module.css";
import { ContextUsageMenu, McpInventoryContext } from "../../workbench/context-usage";
import { UiSessionTimeline } from "../../workbench/runtime/activation";
import { useConversationScroll } from "./use-conversation-scroll";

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
  projection, sessions, registry, markdown, theme, rawMode, workspaceMeta, newChat, permissionSession, composerCommands, onRunAgentCommand, onSend, onSteer, onCancel, onCreateSession, onChooseWorkspace, onRespondInteraction, openPanel,
}: UiShellRenderProps) {
  const [draftsByScope,setDraftsByScope]=useState<Record<string,MentionDraft>>({});
  const oldMcpInventory = useContext(McpInventoryContext);
  const mcpServices=useContext(CodingMcpServices);
  const loadMcpInventory=useMemo(()=>mcpServices?.list??(oldMcpInventory?async()=>
    (await oldMcpInventory()).map(row=>({...row,mounted:true})):undefined),[mcpServices?.list,oldMcpInventory]);
  const [mcpInventory, setMcpInventory] = useState<readonly import("@duya/ui").HostMcpService[]>([]);
  const [mcpLoading, setMcpLoading] = useState(false);
  const [mcpError, setMcpError] = useState(false);
  useEffect(() => {
    if (!loadMcpInventory) return;
    let active = true;
    setMcpLoading(true);
    setMcpError(false);
    void loadMcpInventory().then(servers => {
      if (active) setMcpInventory(servers);
    }).catch(() => {
      if (active) setMcpError(true);
    }).finally(() => {
      if (active) setMcpLoading(false);
    });
    return () => { active = false; };
  }, [loadMcpInventory]);
  const [modelQuery, setModelQuery] = useState("");
  const [effortError, setEffortError] = useState<{ actorId: string; message: string }>();
  const locale = useUiLocale();
  const zh = locale.toLowerCase().startsWith("zh");
  const labels = shellMessages(zh ? "zh" : "en");
  const attachmentPort = useContext(CodingAttachments);
  const picker = useRef<HTMLInputElement>(null);
  const attachmentScope = newChat ? "new" : projection?.actorId ?? "none";
  const scope=newChat?`new:${newChat.mentionScope??""}`:attachmentScope;
  const draft=draftsByScope[scope]??EMPTY_MENTION_DRAFT;
  const setDraft=(next:MentionDraft)=>setDraftsByScope(current=>({...current,[scope]:next}));
  const getSources=useContext(CodingMentionSources);
  const projectActorId=newChat?null:projection?.actorId??null;
  const sources=useMemo<readonly MentionSource[]>(()=>[
    ...getSources(projectActorId),...(registry.getMentionSources?.(projectActorId)??[]),
    ...(mcpInventory.length?[{id:"coding.mcp",async search(query:string){
      return mcpInventory.filter(item=>item.mounted&&item.enabled!==false&&item.id.toLowerCase().includes(query.toLowerCase()))
        .map(item=>({label:item.id,target:{kind:"mcp_server",id:item.id},source:"MCP",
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

  const { scrollRegion, timeline, atBottom, trackScroll, scrollToBottom } =
    useConversationScroll(attachmentScope, projection);

  const agentCommands=projection&&onRunAgentCommand&&!running
    ? getAgentCommands(projection).filter(command=>!command.clientAction) : [];
  const shellCommands=(composerCommands??[]).filter(item=>!agentCommands.some(command=>command.name===item.name));
  const commands=[...agentCommands.map(command=>({name:command.name,
    description:command.description??"",source:"Harness"})),...shellCommands];

  const runCommand=async(text:string)=>{
    const invocation=parseComposerCommand(text);
    if(!invocation) return false;
    const command=agentCommands.find(item=>item.name===invocation.name||item.aliases?.includes(invocation.name));
    if(command&&onRunAgentCommand){await onRunAgentCommand(command.name,invocation.argument);return true;}
    const local=shellCommands.find(item=>item.name===invocation.name);
    if(local){
      if(local.argument?.startsWith("<")&&!invocation.argument)throw new Error(`Expected ${local.argument}`);
      if(!local.argument&&invocation.argument)throw new Error(zh?"此命令不接收参数。":"This command does not accept arguments.");
      await local.run(invocation.argument);return true;
    }
    return false;
  };

  const submitDraft=({text,mentions}:MentionDraft)=>{
    if (submitPending.current) return;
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
        if(!await (mentions.length?newChat.submit(text,drafts.length?drafts:undefined,mentions):
          newChat.submit(text,drafts.length?drafts:undefined))) return;
      }else{
        const send=running&&onSteer?onSteer:onSend;
        if(!send)return;
        if(mentions.length)await send(text,drafts.length?drafts:undefined,mentions);
        else if(drafts.length)await send(text,drafts);
        else await send(text);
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
  const meta = (
    <>
      {workspaceMeta?.branch ? <span><Icon name="branch" size="sm" />{workspaceMeta.branch}</span> : null}
      {workspaceMeta?.environment ? <span>{workspaceMeta.environment}</span> : null}
      {(permissionSession || projection) && <span className={styles.sessionControls}>
        {permissionSession && <SessionPermissionMenu key={`permissions:${permissionSession.actorId}`} session={permissionSession} zh={zh} />}
        {projection && <ContextUsageMenu key={`context:${projection.actorId}`} projection={projection} locale={locale} onRun={onRunAgentCommand} />}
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
        <div className={styles.timeline} ref={timeline}>
          {projection
            ? <UiSessionTimeline projection={projection} activated={activated} theme={theme} rawMode={rawMode} respondInteraction={onRespondInteraction} workspace={activeWorkspace}
                openFile={openPanel ? (path, line) => openPanel("builtin.files", { path, line }) : undefined} />
            : <EmptyState className={styles.empty}>{zh ? "没有活动会话" : "No active session"}</EmptyState>}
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
            <CodingComposer key={scope} attachments={<DraftAttachments drafts={drafts} disabled={sending || newChat?.pending} remove={key => {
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
              disabled={newChat?.pending || sending}
              label={zh ? "消息输入" : "Message input"}
              placeholder={expanded?(zh?"描述你想做什么，输入 / 使用命令，输入 @ 添加上下文":"Describe what to build. / for commands, @ for context.")
                :running?labels.composerSteer:labels.composerContinue}
              submitLabel={running && onSteer ? (zh ? "补充指令" : "Steer") : (zh ? "发送" : "Send")}
              stopLabel={zh ? "停止" : "Stop"}
              onStop={running && onCancel ? () => void onCancel() : undefined}
              above={newChat || atBottom ? undefined : (
                <IconButton icon="arrowDown" label={labels.scrollToBottom} onClick={scrollToBottom} />
              )}
              contextMenu={{theme,attach:attach?()=>picker.current?.click():undefined,
                mcp:loadMcpInventory?{services:mcpInventory,loading:mcpLoading,failed:mcpError,manage:mcpServices?.manage}:undefined}}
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
