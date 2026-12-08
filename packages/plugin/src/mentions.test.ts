import {describe,expect,it} from "vitest";
import { adaptMentionEdit, detectComposerTrigger, insertMention, parseComposerCommand, parseMentionBindings,
  sliceMentionDraft, spliceMentionDraft,trimMentionDraft } from "./mentions.js";
const file={label:"README.md",target:{kind:"file",id:"/workspace/docs/README.md",scope:"actor_A"}};
const initial=insertMention({text:" 雨 @rea",mentions:[]},3,7,file);

describe("structured composer input",()=>{
  it("preserves a selected binding across Unicode offsets, trimming and copying",()=>{
    expect(initial.text).toBe(" 雨 @README.md ");
    const clean=trimMentionDraft(initial);
    expect(parseMentionBindings(clean.mentions,clean.text)).toEqual([{start:2,end:12,...file}]);
    const clip=sliceMentionDraft(clean,2,12);
    const pasted=spliceMentionDraft({text:"See ",mentions:[]},4,4,clip);
    expect(pasted.mentions[0]).toMatchObject({start:4,end:14,target:file.target});
  });
  it("never infers a binding from visible text or identity collisions",()=>{
    expect(parseMentionBindings(undefined,"@README.md")).toEqual([]);
    const dup={text:initial.text+initial.text,mentions:initial.mentions};
    const removed=adaptMentionEdit(dup,initial.text,{start:0,end:initial.text.length});
    expect(removed.mentions).toEqual([]);
    const modified=adaptMentionEdit(initial,initial.text.replace("README","notes"),{start:4,end:10});
    expect(modified.mentions).toEqual([]);
    expect(()=>parseMentionBindings([{...initial.mentions[0],start:0}],initial.text)).toThrow();
  });
  it("separates commands, emails, and arbitrary plugin reference kinds",()=>{
    expect(detectComposerTrigger("someone@example",15)).toBeUndefined();
    expect(detectComposerTrigger("请看 @rea",7)).toMatchObject({kind:"mention",query:"rea"});
    expect(detectComposerTrigger("/compact",8)).toMatchObject({kind:"command",query:"compact"});
    expect(parseComposerCommand("/pkg:review --quick")).toEqual({name:"pkg:review",argument:"--quick"});
    expect(parseComposerCommand("/pkg:review\nsecond line")).toBeUndefined();
    expect(insertMention({text:"@",mentions:[]},0,1,{label:"item",target:{kind:"vendor.task",id:"1"}}).mentions[0]?.target.kind).toBe("vendor.task");
  });
});
