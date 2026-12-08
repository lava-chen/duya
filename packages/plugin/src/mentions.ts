/** Shared Harness input protocol. IDs are opaque to the composer, not grants. */
export interface MentionTarget { readonly kind: string; readonly id: string; readonly scope?: string }
export interface MentionCandidate {
  readonly target: MentionTarget;
  readonly label: string;
  readonly detail?: string;
  readonly source?: string;
}
export interface MentionBinding {
  readonly start: number;
  readonly end: number;
  readonly target: MentionTarget;
  readonly label: string;
}
export interface MentionDraft {
  readonly text: string;
  readonly mentions: readonly MentionBinding[];
}
export interface MentionSource {
  readonly id: string;
  search(query: string, signal: AbortSignal): Promise<readonly MentionCandidate[]>;
}
export const MAX_MENTIONS = 12;
export const EMPTY_MENTION_DRAFT: MentionDraft = Object.freeze({text:"",mentions:Object.freeze([])});
export const MENTION_CLIPBOARD = "application/x-duya-mention-draft+json";

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** Offsets are UTF-16, in the exact submitted visible text. Unknown types confer no authority. */
export function parseMentionBindings(value: unknown, text: string): MentionBinding[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_MENTIONS) throw new Error("Invalid mention list");
  let previousEnd = 0;
  return value.map(item => {
    if (!record(item) || !record(item.target)) throw new Error("Invalid mention");
    const {start,end,label,target} = item;
    if (typeof start !== "number" || typeof end !== "number" || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start < previousEnd || end <= start || end > text.length ||
      typeof label !== "string" || !label.trim() || label.length > 160 || /[\x00-\x1f\x7f]/u.test(label) ||
      typeof target.kind !== "string" || !/^[a-z][a-z0-9_.-]{0,63}$/u.test(target.kind) ||
      typeof target.id !== "string" || !target.id.trim() || target.id.length > 1024 || /[\x00-\x1f\x7f]/u.test(target.id) ||
      (target.scope!==undefined&&(typeof target.scope!=="string"||!target.scope||target.scope.length>200||!/^[a-zA-Z0-9_.:-]+$/u.test(target.scope))) ||
      text.slice(start,end) !== `@${label}`) throw new Error("Invalid mention binding");
    previousEnd = end;
    return {start,end,label,target:{kind:target.kind,id:target.id,...(target.scope?{scope:target.scope as string}:{})}};
  });
}

export function spliceMentionDraft(draft: MentionDraft, start: number, end: number, inserted: MentionDraft): MentionDraft {
  const shift = inserted.text.length - (end - start);
  const map = (item: MentionBinding, offset: number) => ({...item,start:item.start+offset,end:item.end+offset});
  return {text:draft.text.slice(0,start)+inserted.text+draft.text.slice(end),mentions:[
    ...draft.mentions.filter(item=>item.end<=start),
    ...inserted.mentions.map(item=>map(item,start)),
    ...draft.mentions.filter(item=>item.start>=end).map(item=>map(item,shift)),
  ]};
}
export function sliceMentionDraft(draft: MentionDraft,start: number,end: number): MentionDraft {
  return {text:draft.text.slice(start,end),mentions:draft.mentions.filter(item=>item.start>=start&&item.end<=end)
    .map(item=>({...item,start:item.start-start,end:item.end-start}))};
}
export function trimMentionDraft(draft: MentionDraft): MentionDraft {
  const start = draft.text.length-draft.text.trimStart().length;
  return sliceMentionDraft(draft,start,Math.max(start,draft.text.trimEnd().length));
}
export function insertMention(draft: MentionDraft, start: number, end: number, item: MentionCandidate): MentionDraft {
  const token = `@${item.label}`;
  const added = {text:`${token} `,mentions:[{start:0,end:token.length,label:item.label,target:item.target}]};
  const next = spliceMentionDraft(draft,start,end,added);
  return {...next,mentions:parseMentionBindings(next.mentions,next.text)};
}
export function detectComposerTrigger(text: string, caret: number) {
  const before = text.slice(0,caret);
  const slash = /^\/([\p{L}\p{N}_:.-]*)$/u.exec(before);
  if (slash) return {kind:"command" as const,query:slash[1]!,start:0,end:caret};
  const at = /(?:^|\s)@([^\s@]*)$/u.exec(before);
  if (!at) return undefined;
  const start = caret - at[1]!.length - 1;
  const remainder = /^[^\s@]*/u.exec(text.slice(caret))?.[0] ?? "";
  return {kind:"mention" as const,query:at[1]!,start,end:caret+remainder.length};
}

export function adaptMentionEdit(draft: MentionDraft, text: string, before?: {start:number;end:number;type?:string}): MentionDraft {
  if (before) {
    let {start,end} = before;
    const count = text.length-draft.text.length+(end-start);
    if (start===end && count<0 && before.type?.startsWith("delete")) {
      if (before.type.endsWith("Backward")) start+=count;
      else end-=count;
    }
    const inserted = text.length-draft.text.length+(end-start);
    if (start>=0 && inserted>=0 && text.slice(0,start)===draft.text.slice(0,start)
      && text.slice(start+inserted)===draft.text.slice(end)) {
      return spliceMentionDraft(draft,start,end,{text:text.slice(start,start+inserted),mentions:[]});
    }
  }
  // Without a trustworthy edit range, do not move a binding onto a lookalike token.
  if (text===draft.text) return draft;
  return {text,mentions:[]};
}

/** Only a single-line, leading slash token is eligible for explicit dispatch. */
export function parseComposerCommand(text: string): { name:string; argument:string } | undefined {
  const match=/^\/([a-z0-9_:.\-]+)(?:[ \t]+([^\r\n]*))?$/iu.exec(text.trim());
  return match ? {name:match[1]!,argument:match[2]??""} : undefined;
}

/** A trusted extension supplies discovery and encoding for one Harness protocol. */
export interface ComposerWorkspacePort {
  listWorkspaceFiles(actorId:string,path:string,cursor?:string): Promise<{
    entries: {name:string;kind:"file"|"dir"|"other"}[]; next_cursor:string|null;
  }>;
  readWorkspaceFile(actorId:string,path:string):Promise<string>;
}
export interface ComposerInputContribution {
  readonly protocol:string;
  sources(input:{actorId:string;workspace:ComposerWorkspacePort;
    listResources?(prefix:string): Promise<readonly {resource:string}[]>;
  }): readonly MentionSource[];
  encode(draft:MentionDraft,options:{steer:boolean;expectedTurnId?:string}): import("@duya-ai/protocol").JsonValue;
}
