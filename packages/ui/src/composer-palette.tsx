import React, {useEffect, useId, useState, type KeyboardEvent, type ReactNode} from "react";
import {FloatingPortal, autoUpdate, flip, offset, shift, size, useFloating} from "@floating-ui/react";
import {detectComposerTrigger, type MentionCandidate, type MentionDraft, type MentionSource} from "@duya/plugin/session";
import {Icon, type IconName} from "./primitives";
import "./composer-palette.css";

export interface ComposerCommand { name: string; description: string; source?: string; argument?: string }
export type PaletteItem =
  | {kind:"command"; command: ComposerCommand}
  | {kind:"mention"; candidate: MentionCandidate};

/** The shell supplies sources and executable commands; the picker never calls capabilities. */
export function useComposerPalette(draft: MentionDraft, caret: number, sources: readonly MentionSource[],
  commands: readonly ComposerCommand[], disabled: boolean, search?: string) {
  const id = useId();
  const [closed, setClosed] = useState<string>();
  const [index, setIndex] = useState(0);
  const [matches,setMatches] = useState<{key:string;items:readonly MentionCandidate[];pending:boolean}>({key:"",items:[],pending:false});
  const trigger = disabled || search !== undefined ? undefined : detectComposerTrigger(draft.text,caret);
  const key = search !== undefined ? `search:${search}` : trigger ? `${trigger.kind}:${trigger.start}:${trigger.query}` : "";
  const open = !disabled && (search !== undefined || Boolean(trigger && key!==closed));
  const query = search ?? trigger?.query ?? "";
  const mentions = open && (trigger?.kind==="mention" || Boolean(search?.trim()));
  useEffect(()=>{setIndex(0);setClosed(undefined);},[key]);
  useEffect(()=>{
    if (!mentions || !sources.length) return;
    const controller = new AbortController();
    setMatches({key,items:[],pending:true});
    const timer = setTimeout(()=>{
      void Promise.allSettled(sources.map(source=>Promise.resolve().then(()=>source.search(query,controller.signal)))).then(results=>{
        if (controller.signal.aborted) return;
        const seen = new Set();
        setMatches({key,pending:false,items:results.flatMap(result=>result.status==="fulfilled"?result.value:[])
          .filter(item=>{
            const fingerprint=JSON.stringify(item.target);
            if(seen.has(fingerprint)) return false;
            seen.add(fingerprint);return true;
          }).slice(0,24)});
      });
    },90);
    return ()=>{clearTimeout(timer);controller.abort();};
  },[key,mentions,query,sources]);
  const needle = query.trim().toLowerCase();
  const ranked = (value:string, detail?:string) => value.toLowerCase().startsWith(needle) ? 0
    : value.toLowerCase().includes(needle) ? 1 : detail?.toLowerCase().includes(needle) ? 2 : 3;
  const items: PaletteItem[] = !open ? [] : [
    ...(search !== undefined || trigger?.kind==="command"
      ? commands.filter(cmd=>ranked(cmd.name,cmd.description)<3).map(command=>({kind:"command" as const,command})) : []),
    ...(mentions && matches.key===key?matches.items.map(candidate=>({kind:"mention" as const,candidate})):[]),
  ].sort((a,b)=>{
    const score=(item:PaletteItem)=>item.kind==="command"?ranked(item.command.name,item.command.description):
      ranked(item.candidate.label,item.candidate.detail);
    return score(a)-score(b);
  }).slice(0,24);
  const selected = Math.min(index, Math.max(items.length-1,0));
  return {id,open,items,selected,trigger,loading:mentions&&!!sources.length&&(matches.key!==key||matches.pending),
    dismiss:()=>setClosed(key),move:(delta:number)=>setIndex(i=>(i+delta+items.length)%Math.max(items.length,1))};
}

/** One anchored and viewport-aware surface for both inline and explicit pickers. */
export function ComposerPopover({anchor,open,preferBelow,children,onOutside,onKeyDown,theme}:{
  anchor:HTMLElement|null; open:boolean; preferBelow?:boolean; children:ReactNode;
  onOutside?:()=>void; onKeyDown?:(event:KeyboardEvent<HTMLDivElement>)=>void; theme?:string;
}) {
  const {refs,floatingStyles,placement} = useFloating({
    open, placement:preferBelow?"bottom-start":"top-start", strategy:"fixed",
    elements:{reference:anchor}, whileElementsMounted:autoUpdate,
    middleware:[offset(8),flip({padding:10}),shift({padding:10}),size({padding:10,apply({availableWidth,availableHeight,rects,elements}){
      Object.assign(elements.floating.style,{width:`${Math.min(rects.reference.width,availableWidth)}px`,
        maxHeight:`${Math.max(0,Math.min(410,availableHeight))}px`});
    }})],
  });
  useEffect(()=>{
    if(!open||!onOutside)return;
    const onPointer=(event:PointerEvent)=>{
      if(event.target instanceof Node && !anchor?.contains(event.target) && !refs.floating.current?.contains(event.target)) onOutside();
    };
    document.addEventListener("pointerdown",onPointer,true);
    return()=>document.removeEventListener("pointerdown",onPointer,true);
  },[open,onOutside,anchor,refs]);
  if(!open||!anchor)return null;
  const root=anchor.closest<HTMLElement>("[data-duya-shell], [data-duya-workbench]");
  return <FloatingPortal root={root ?? undefined}><div ref={refs.setFloating} style={floatingStyles} data-theme={theme}
    data-placement={placement} onKeyDown={onKeyDown} className="duya-menu duya-composer-palette">{children}</div></FloatingPortal>;
}

export function ComposerPaletteRow({icon,title,description,end,selected,disabled,id,option,onClick}:{
  icon:IconName;title:string;description?:string;end?:ReactNode;selected?:boolean;disabled?:boolean;
  id?:string;option?:boolean;onClick():void;
}) {
  return <button id={id} type="button" role={option?"option":undefined}
    aria-selected={option?Boolean(selected):undefined} disabled={disabled}
    data-selected={selected||undefined} className="duya-menu-item duya-composer-palette-row" onMouseDown={event=>event.preventDefault()} onClick={onClick}>
    <Icon name={icon} size="sm" />
    <span className="duya-menu-label duya-composer-palette-title">{title}</span>
    {description && <span className="duya-menu-value duya-composer-palette-description" title={description}>{description}</span>}
    {end && <span className="duya-menu-value duya-composer-palette-end">{end}</span>}
  </button>;
}

export function ComposerPalette({palette,onSelect,loadingLabel,emptyLabel,label,showPrefix=true,hideEmpty=false}:{
  palette: ReturnType<typeof useComposerPalette>;onSelect(item:PaletteItem):void;
  loadingLabel:string;emptyLabel:string;label:string;showPrefix?:boolean;hideEmpty?:boolean;
}) {
  useEffect(()=>{
    if(!palette.open)return;
    const row=document.getElementById(`${palette.id}-${palette.selected}`);
    const list=row?.closest(".duya-composer-palette-body")??row?.closest(".duya-composer-palette-list");
    if(row&&list) {
      const item=row.getBoundingClientRect(), box=list.getBoundingClientRect();
      if(item.top<box.top) list.scrollTop+=item.top-box.top;
      else if(item.bottom>box.bottom) list.scrollTop+=item.bottom-box.bottom;
    }
  },[palette.id,palette.open,palette.selected,palette.items.length]);
  if(!palette.open || (hideEmpty&&!palette.items.length&&!palette.loading)) return null;
  return <div className="duya-composer-palette-list" id={palette.id} role="listbox" aria-label={label}>
    {!palette.items.length && <div className="duya-menu-section" role="status">{palette.loading?loadingLabel:emptyLabel}</div>}
    {palette.items.map((item,index)=>{
      const candidate = item.kind==="mention"?item.candidate:undefined;
      const command = item.kind==="command"?item.command:undefined;
      const kind=candidate?.target.kind;
      return <ComposerPaletteRow id={`${palette.id}-${index}`} key={candidate?JSON.stringify(candidate.target):command!.name}
        option selected={palette.selected===index}
        title={candidate?`${showPrefix?"@":""}${candidate.label}`:`${showPrefix?"/":""}${command!.name}`}
        icon={kind==="file"?"files":kind==="skill"?"bolt":kind?"plugin":"terminal"}
        description={candidate?.detail??command?.description} onClick={()=>onSelect(item)} />;
    })}
  </div>;
}
