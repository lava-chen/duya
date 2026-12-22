import {adaptMentionEdit, insertMention, MAX_MENTIONS, MENTION_CLIPBOARD, parseMentionBindings, sliceMentionDraft, spliceMentionDraft,
  trimMentionDraft, type MentionDraft, type MentionSource} from "@duya/plugin/session";
import {ComposerPalette, ComposerPaletteRow, ComposerPopover, useComposerPalette, type ComposerCommand, type HostMcpService, type PaletteItem} from "@duya/ui";
import React, { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { Icon, Tooltip } from "@duya/ui/primitives";
import styles from "./coding-composer.module.css";

export interface CodingComposerProps {
  cardRef?: Ref<HTMLDivElement>;
  value: string;
  onChange(value: string): void;
  onSubmit(text: string): void;
  contextMenu?: {
    theme?: string;
    attach?: () => void;
    mcp?: {attach?:(server:string)=>void; refresh?:()=>void; toggle?:(id:string,enabled:boolean)=>void; services: readonly HostMcpService[]; loading?: boolean; failed?: boolean; manage?: () => void};
  };
  structured?: {
    draft: MentionDraft;
    onChange(draft: MentionDraft): void;
    onSubmit(draft: MentionDraft): void;
    sources: readonly MentionSource[];
    commands: readonly ComposerCommand[];
    selectCommand(name:string, fromMenu?:boolean): string | void;
    zh: boolean;
  };
  /** Stops the active turn; a non-empty draft can still steer it. */
  onStop?: () => void;
  label: string;
  submitLabel: string;
  stopLabel?: string;
  placeholder?: string;
  /** First message of a session: taller card with the context row above it. */
  expanded?: boolean;
  /** Leading control of the action row, i.e. the add/context menu. */
  leading?: ReactNode;
  /** Trailing controls placed before the send button, i.e. the model selector. */
  trailing?: ReactNode;
  /** Context selectors; rendered above the card when expanded. */
  context?: ReactNode;
  attachments?: ReactNode;
  hasAttachments?: boolean;
  onAttachFiles?: (files: readonly File[], origin?: "local_file" | "clipboard") => void;
  /** A single row of session controls or draft launch-context selectors. */
  footer?: ReactNode;
  disabled?: boolean;
  submitDisabled?: boolean;
}

/**
 * The Coding workbench composer. Its shape is a Coding decision, so it lives here
 * instead of in the shared `@duya/ui` agent primitives.
 */
export function CodingComposer({
  cardRef, value, onChange, onSubmit, structured, contextMenu, onStop, label, submitLabel, stopLabel, placeholder,
  expanded = false, leading, trailing, context, footer, disabled, submitDisabled, attachments, hasAttachments, onAttachFiles,
}: CodingComposerProps) {
  const textarea = useRef<HTMLTextAreaElement>(null);
  const [caret,setCaret] = useState(0);
  const [composing,setComposing] = useState(false);
  const [anchor,setAnchor] = useState<HTMLDivElement|null>(null);
  const setCard = useRef(cardRef);
  setCard.current=cardRef;
  const card = React.useCallback((element:HTMLDivElement|null)=>{
    setAnchor(element);
    const ref=setCard.current;
    if(typeof ref==="function") ref(element);
    else if(ref) ref.current=element;
  },[]);
  const [view,setView]=useState<"home"|"mcp">();
  const [query,setQuery]=useState("");
  const [mcpIndex,setMcpIndex]=useState(0);
  const triggerButton=useRef<HTMLButtonElement>(null);
  const searchField=useRef<HTMLInputElement>(null);
  const setSearchField=React.useCallback((input:HTMLInputElement|null)=>{
    searchField.current=input;
    input?.focus();
  },[]);
  useEffect(()=>{setMcpIndex(0);},[query,view]);
  useEffect(()=>{if(disabled)setView(undefined);},[disabled]);
  const closeMenu=(restoreFocus=false)=>{
    setView(undefined);setQuery("");
    if(restoreFocus)triggerButton.current?.focus();
  };
  const openView=(next:"home"|"mcp")=>{if(next==="mcp")contextMenu?.mcp?.refresh?.();setQuery("");setView(next);};
  const history = useRef<{undo:MentionDraft[];redo:MentionDraft[]}>({undo:[],redo:[]});
  const edit = useRef<{start:number;end:number;type?:string} | undefined>(undefined);
  const wantedCursor = useRef<number | undefined>(undefined);
  const focusAt = (position:number) => {wantedCursor.current=position;setCaret(position);};
  useLayoutEffect(()=>{
    const target=wantedCursor.current;
    if(target===undefined||!textarea.current) return;
    wantedCursor.current=undefined;
    textarea.current.focus();
    textarea.current.setSelectionRange(target,target);
  });
  const draft = structured?.draft ?? {text:value,mentions:[]};
  const palette = useComposerPalette(draft,caret,structured?.sources??[],structured?.commands??[],
    !structured||Boolean(disabled)||composing||view==="mcp",view==="home"?query:undefined);
  const zh=structured?.zh??false;
  const listLabel=zh?"命令和引用":"Commands and references";
  const loadingLabel=zh?"正在搜索…":"Searching…";
  const emptyLabel=zh?"没有匹配项":"No matches";
  const serverRows=(contextMenu?.mcp?.services??[]).filter(server=>((server.displayName??"")+" "+server.id).toLowerCase().includes(query.trim().toLowerCase()));
  const pickable=serverRows.filter(server=>server.mounted&&!server.unavailable&&!server.sessionDisabled&&server.enabled!==false);
  const needle=query.trim().toLowerCase();
  const offerAttachment=Boolean(contextMenu?.attach)&&["attach","附加","附件"].some(name=>name.includes(needle));
  const offerMcp=Boolean(contextMenu?.mcp)&&["mcp","apps","应用"].some(name=>name.includes(needle));
  const updateDraft = (next:MentionDraft) => {
    if (!structured) return;
    if (draft.text===next.text && draft.mentions===next.mentions) return;
    history.current.undo = [...history.current.undo.slice(-79),draft];
    history.current.redo = [];
    structured.onChange(next);
  };
  const select = (item:PaletteItem) => {
    if (!structured || (!view&&!palette.trigger)) return;
    const fromMenu=Boolean(view);
    const start=fromMenu?caret:palette.trigger!.start;
    const end=fromMenu?caret:palette.trigger!.end;
    if (item.kind==="command") {
      const replacement=structured.selectCommand(item.command.name,fromMenu);
      if (!fromMenu || (replacement !== undefined && !draft.text.trim())) {
        updateDraft({text:replacement??"",mentions:[]});
        focusAt(replacement?.length??0);
      } else focusAt(caret);
    } else if (draft.mentions.length<MAX_MENTIONS) {
      try {
        const space=fromMenu&&start>0&&!/\s/u.test(draft.text[start-1]!)?" ":"";
        const insertion=space?spliceMentionDraft(draft,start,end,{text:space,mentions:[]}):draft;
        const at=start+space.length;
        const next=insertMention(insertion,at,space?at:end,item.candidate);
        updateDraft(next);
        focusAt(at+item.candidate.label.length+2);
      } catch { /* Ignore an invalid candidate without modifying the draft. */ }
    }
    if(fromMenu)closeMenu();
    else palette.dismiss();
  };
  const selectServer=(id:string)=>select({kind:"mention",candidate:{label:serverRows.find(row=>row.id===id)?.displayName??id,target:{kind:"mcp_server",id}}});
  useLayoutEffect(()=>{
    const element=textarea.current;
    if(!element||!structured) return;
    const remember=(event:Event)=>{edit.current={start:element.selectionStart,end:element.selectionEnd,type:(event as InputEvent).inputType};};
    element.addEventListener("beforeinput",remember);
    return ()=>element.removeEventListener("beforeinput",remember);
  },[Boolean(structured)]);
  const measureField = useRef<HTMLTextAreaElement>(null);
  const leadingSlot = useRef<HTMLDivElement>(null);
  const trailingSlot = useRef<HTMLDivElement>(null);
  const [wraps, setWraps] = useState(false);
  const showAttachments = Boolean(hasAttachments && attachments);
  const showReferences = !!structured && draft.mentions.length>0;
  const showTop = showAttachments || showReferences;
  const multiLine = !expanded && (showTop || value.includes("\n") || wraps);

  useLayoutEffect(() => {
    const probe = measureField.current;
    const card = probe?.parentElement;
    const start = leadingSlot.current;
    const end = trailingSlot.current;
    if (!probe || !card || !start || !end || expanded) return;
    // Always measure the one-line layout's available width, even after the field
    // has expanded to full width, so soft wraps don't make the layout oscillate.
    const update = () => {
      const cardStyle = getComputedStyle(card);
      const number = (value: string) => Number.parseFloat(value) || 0;
      const width = card.clientWidth - number(cardStyle.paddingInlineStart) - number(cardStyle.paddingInlineEnd)
        - 2 * number(cardStyle.columnGap) - start.offsetWidth - end.offsetWidth;
      probe.style.inlineSize = `${Math.max(1, width)}px`;
      setWraps(probe.scrollHeight > probe.clientHeight + 1);
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    for (const element of [card, start, end]) observer.observe(element);
    return () => observer.disconnect();
  }, [expanded, value]);
  const canSend = Boolean(value.trim()) || Boolean(hasAttachments);
  const submit = () => {
    if (disabled || submitDisabled || !canSend || composing) return;
    if (structured) {
      structured.onSubmit(trimMentionDraft(draft));
      history.current={undo:[],redo:[]};
      palette.dismiss();
    } else onSubmit(value.trim());
  };
  // Older Chromium engines lack field-sizing; remeasure when text or wrapping changes.
  useLayoutEffect(() => {
    const node = textarea.current;
    if (!node || globalThis.CSS?.supports?.("field-sizing", "content")) return;
    const resize = () => {
      node.style.blockSize = "auto";
      node.style.blockSize = `${node.scrollHeight}px`;
    };
    resize();
    const card = node.parentElement;
    if (!card || typeof ResizeObserver === "undefined") return;
    let width = card.clientWidth;
    const observer = new ResizeObserver(() => {
      if (width === card.clientWidth) return;
      width = card.clientWidth;
      resize();
    });
    observer.observe(card);
    return () => observer.disconnect();
  }, [value, expanded, showAttachments]);

  const field = (
    <textarea ref={textarea} className={styles.field} rows={1} aria-label={label} placeholder={placeholder}
      value={value} disabled={disabled}
      aria-controls={palette.open?palette.id:undefined}
      aria-activedescendant={palette.open&&palette.items.length?`${palette.id}-${palette.selected}`:undefined}
      onSelect={event=>setCaret(event.currentTarget.selectionStart)}
      onCompositionStart={()=>setComposing(true)} onCompositionEnd={()=>setComposing(false)}
      onChange={event => {
        const input=event.currentTarget;
        if (structured) {
          updateDraft(adaptMentionEdit(draft,input.value,edit.current));
          edit.current=undefined;
          setCaret(input.selectionStart);
        } else onChange(input.value);
      }}
      onCopy={event=>{
        if (!structured) return;
        const part=sliceMentionDraft(draft,event.currentTarget.selectionStart,event.currentTarget.selectionEnd);
        if(!part.text) return;
        event.clipboardData.setData("text/plain",part.text);
        if(part.mentions.length) event.clipboardData.setData(MENTION_CLIPBOARD,JSON.stringify(part));
        event.preventDefault();
      }}
      onCut={event=>{
        if (!structured||disabled) return;
        const {selectionStart:start,selectionEnd:end}=event.currentTarget;
        if(start===end) return;
        const part=sliceMentionDraft(draft,start,end);
        event.clipboardData.setData("text/plain",part.text);
        if(part.mentions.length) event.clipboardData.setData(MENTION_CLIPBOARD,JSON.stringify(part));
        event.preventDefault();
        updateDraft(spliceMentionDraft(draft,start,end,{text:"",mentions:[]}));
        focusAt(start);
      }}
      onPaste={event => {
        const files = [...event.clipboardData.files];
        if (onAttachFiles && files.length) {
          event.preventDefault();
          if (!disabled) onAttachFiles(files, "clipboard");
          return;
        }
        if (!structured||disabled) return;
        const {selectionStart:start,selectionEnd:end}=event.currentTarget;
        const text=event.clipboardData.getData("text/plain");
        if(!text) return;
        let mentions:MentionDraft["mentions"]=[];
        try {
          const payload=JSON.parse(event.clipboardData.getData(MENTION_CLIPBOARD));
          if(payload?.text===text) mentions=parseMentionBindings(payload.mentions,text);
        } catch { /* Ordinary clipboard data is plain text. */ }
        let next=spliceMentionDraft(draft,start,end,{text,mentions});
        if(next.mentions.length>MAX_MENTIONS) next=spliceMentionDraft(draft,start,end,{text,mentions:[]});
        event.preventDefault();
        updateDraft(next);
        focusAt(start+text.length);
      }}
      onKeyDown={event => {
        const node=event.currentTarget;
        if(event.nativeEvent.isComposing||event.keyCode===229||composing) return;
        if(structured&&(event.ctrlKey||event.metaKey)&&["z","y"].includes(event.key.toLowerCase())) {
          event.preventDefault();
          const redo=event.shiftKey||event.key.toLowerCase()==="y";
          const state=history.current;
          const next=(redo?state.redo:state.undo).pop();
          if(next) { (redo?state.undo:state.redo).push(draft);structured.onChange(next);focusAt(next.text.length); }
          return;
        }
        if(palette.open) {
          if(event.key==="Escape"){event.preventDefault();event.stopPropagation();palette.dismiss();return;}
          if(event.key==="ArrowDown"||event.key==="ArrowUp"){event.preventDefault();palette.move(event.key==="ArrowDown"?1:-1);return;}
          if((event.key==="Enter"&&!event.shiftKey||event.key==="Tab")&&palette.items.length) {
            event.preventDefault();select(palette.items[palette.selected]!);return;
          }
          if(event.key==="Enter"&&!event.shiftKey&&palette.loading){event.preventDefault();return;}
        }
        if (event.key !== "Enter" || event.shiftKey || event.altKey || event.nativeEvent.isComposing) return;
        event.preventDefault();
        if (!event.repeat) submit();
      }} />
  );
  const controls = (
    <>
      {trailing}
      {onStop && stopLabel && !canSend ? (
        <button type="button" className={styles.send} data-variant="stop" aria-label={stopLabel} onClick={onStop}>
          <span className={styles.stopGlyph} aria-hidden="true" />
        </button>
      ) : (
        <>
          {onStop && stopLabel && (
            <button type="button" className={styles.send} data-variant="stop" aria-label={stopLabel} onClick={onStop}>
              <span className={styles.stopGlyph} aria-hidden="true" />
            </button>
          )}
          <button type="submit" className={styles.send} aria-label={submitLabel} disabled={disabled || submitDisabled || !canSend}>
            <Icon name="send" />
          </button>
        </>
      )}
    </>
  );

  return (
    <form className={styles.composer} data-variant={expanded ? "expanded" : multiLine ? "multiline" : "compact"}
      data-with-attachments={showTop || undefined}
      onSubmit={event => { event.preventDefault(); submit(); }}
      onDragOver={event => { if (onAttachFiles && event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
      onDrop={event => {
        if (!onAttachFiles || !event.dataTransfer.files.length) return;
        event.preventDefault();
        if (!disabled) onAttachFiles([...event.dataTransfer.files]);
      }}>
      {expanded && context ? <div className={styles.context}>{context}</div> : null}
      <div className={styles.card} ref={card}>
        {structured && <ComposerPopover anchor={anchor} open={Boolean(view)||palette.open} preferBelow={expanded}
          theme={contextMenu?.theme} onOutside={()=>view?closeMenu():palette.dismiss()} onKeyDown={event=>{
            if(event.key==="Escape"&&!event.nativeEvent.isComposing){
              event.stopPropagation();event.preventDefault();
              if(view==="mcp")openView("home");else closeMenu(true);
            }
          }}>
          {view ? <>
            <div className="duya-menu-search duya-composer-palette-header" onKeyDown={event=>{
              if(event.nativeEvent.isComposing)return;
              if(["ArrowUp","ArrowDown"].includes(event.key)){
                event.preventDefault();const step=event.key==="ArrowUp"?-1:1;
                if(view==="mcp")setMcpIndex(i=>(i+step+pickable.length)%Math.max(pickable.length,1));
                else palette.move(step);
              }
              if(event.key==="Enter"&&event.target===searchField.current){
                event.preventDefault();
                if(view==="mcp"){const row=pickable[mcpIndex];if(row)selectServer(row.id);}
                else {const row=palette.items[palette.selected];if(row)select(row);}
              }
            }}>
              {view==="mcp" && <button type="button" className="duya-icon-button" aria-label={zh?"返回上下文":"Back to context"} onClick={()=>openView("home")}><Icon name="back" size="sm"/></button>}
              <input key={view} ref={setSearchField} value={query} onChange={event=>setQuery(event.currentTarget.value)}
                placeholder={view==="mcp"?(zh?"搜索应用和 MCP…":"Search apps and MCP…"):(zh?"搜索命令、技能和上下文…":"Search commands, skills, and context…")}
                aria-label={view==="mcp"?(zh?"搜索 MCP":"Search MCP"):(zh?"搜索上下文":"Search context")}
                aria-controls={view==="home"?palette.id:undefined}
                aria-activedescendant={view==="home"&&palette.items.length?`${palette.id}-${palette.selected}`:undefined}/>
              {view==="mcp"&&contextMenu?.mcp?.manage&&<button type="button" className="duya-menu-trigger" onClick={()=>{closeMenu();contextMenu.mcp?.manage?.();}}>
                {zh?"管理":"Manage"}<Icon name="arrowUpRight" size="sm"/>
              </button>}
            </div>
            <div className="duya-composer-palette-body">
              {view==="home"?<>
                <ComposerPalette palette={palette} onSelect={select} label={listLabel} loadingLabel={loadingLabel}
                  emptyLabel={emptyLabel} showPrefix={false} hideEmpty={!query.trim()} />
                {(offerAttachment||offerMcp)&&<>
                  {palette.items.length>0&&<div className="duya-menu-separator" role="separator" />}
                  {offerAttachment&&
                    <ComposerPaletteRow icon="attach" title={zh?"附加":"Attach"} onClick={()=>{closeMenu();contextMenu?.attach?.();}}/>}
                  {offerMcp&&
                    <ComposerPaletteRow icon="plugin" title={zh?"应用和 MCP":"Apps and MCP"} end={<Icon name="chevron" size="sm"/>} onClick={()=>openView("mcp")}/>}
                </>}
              </>:<>
                {contextMenu?.mcp?.loading&&<div className="duya-menu-section" role="status">{loadingLabel}</div>}
                {contextMenu?.mcp?.failed&&<div className="duya-menu-section" role="alert">{zh?"无法读取 MCP 服务":"Could not load MCP services"}</div>}
                {!contextMenu?.mcp?.loading&&!contextMenu?.mcp?.failed&&!serverRows.length&&
                  <div className="duya-menu-section" role="status">{emptyLabel}</div>}
                {serverRows.map(server=><React.Fragment key={server.id}><ComposerPaletteRow icon="plugin" title={server.displayName??server.id}
                  description={server.unavailable?(zh?"当前会话无权限":"Unavailable in this chat"):server.sessionDisabled?(zh?"本会话已关闭":"Off in this chat"):server.enabled===false?(zh?"已停用":"Disabled"):!server.mounted?(zh?"未挂载":"Not mounted"):
                    (zh?`已挂载 · ${server.toolNames.length} 个工具`:`Mounted · ${server.toolNames.length} ${server.toolNames.length===1?"tool":"tools"}`)}
                  disabled={!server.mounted||server.unavailable||server.sessionDisabled||server.enabled===false} selected={pickable[mcpIndex]?.id===server.id}
                  end={server.mounted&&!server.unavailable&&!server.sessionDisabled&&server.enabled!==false?(zh?"添加引用":"Add reference"):undefined}
                  onClick={()=>selectServer(server.id)} />
                  {server.unavailable&&server.id.startsWith("duya-connection-")&&contextMenu?.mcp?.attach&&
                    <button type="button" className="duya-menu-trigger" onClick={()=>contextMenu.mcp?.attach?.(server.id)}>
                      {zh?"添加到此会话":"Add to this chat"}
                    </button>}
                  {server.mounted&&!server.unavailable&&contextMenu?.mcp?.toggle&&
                    <label className="duya-menu-section"><input type="checkbox" role="switch"
                      aria-label={(zh?"本会话使用 ":"Use in this chat ")+(server.displayName??server.id)}
                      checked={!server.sessionDisabled} onChange={event=>contextMenu.mcp?.toggle?.(server.id,event.target.checked)} />
                      {zh?"在本会话使用":"Use in this chat"}</label>}
                  </React.Fragment>)}
              </>}
            </div>
          </>:<ComposerPalette palette={palette} onSelect={select} label={listLabel} loadingLabel={loadingLabel}
              emptyLabel={emptyLabel}/>}
        </ComposerPopover>}
        {showTop && <div className={styles.attachmentRow} data-slot="attachments">
          {showAttachments?attachments:null}
          {showReferences && <div className={styles.mentionRow}>{draft.mentions.map(binding=>
            <button key={binding.start} type="button" disabled={disabled} title={binding.target.id}
              aria-label={`${structured?.zh?"移除引用":"Remove reference"} @${binding.label}`}
              onClick={()=>{updateDraft(spliceMentionDraft(draft,binding.start,binding.end,{text:"",mentions:[]}));focusAt(binding.start);}}>
              @{binding.label} <span aria-hidden="true">×</span>
            </button>)}</div>}
        </div>}
        <div className={styles.slot} data-slot="leading" ref={leadingSlot}>{structured&&contextMenu?(
          <Tooltip text={zh?"命令、技能、MCP 等  /":"Commands, skills, MCP  /"}>{tooltip=>
            <button ref={triggerButton} className={styles.contextTrigger} type="button" disabled={disabled}
              aria-label={zh?"添加上下文":"Add context"} aria-describedby={tooltip} aria-expanded={Boolean(view)}
              onClick={()=>view?closeMenu():openView("home")}><Icon name="plus"/></button>
          }</Tooltip>
        ):leading}</div>
        {field}
        <div className={styles.slot} data-slot="trailing" ref={trailingSlot}>{controls}</div>
        {!expanded && <textarea ref={measureField} className={`${styles.field} ${styles.measureField}`}
          aria-hidden="true" tabIndex={-1} readOnly rows={1} value={value} />}
      </div>
      {footer ? <div className={styles.meta}>{footer}</div> : null}
    </form>
  );
}
