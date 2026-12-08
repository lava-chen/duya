import { expect, it, vi } from "vitest";
import { createCodingActor, type CodingRuntime, type CodingTool } from "./actor.js";
import { executeToolBatch } from "../kits/tools.js";

it("resumes a committed tool-ended turn without another model request", async () => {
  const actor = createCodingActor({
    adapter:{identity:{protocol:"example.project/v1"},endTurn:()=> "sent"},
  });
  const initial = actor.initialState();
  expect(initial.protocol).toBe("example.project/v1");
  expect(createCodingActor().initialState().protocol).toBe("duya.coding/v1");
  let state = {...initial,phase:"running",turnStatus:"executing_tools",activeTurnId:"turn",turnId:"turn"};
  const invoke = vi.fn();
  const rt = {
    get state() { return state; },
    extensions:[], kernel:{invoke}, readEntries:async () => [],
    commit:async (patch:{controlState?:typeof state}) => { if (patch.controlState) state=patch.controlState; },
  } as unknown as CodingRuntime;
  await actor.onResume?.(rt);
  expect(state).toMatchObject({phase:"idle",turnStatus:"completed",activeTurnId:null});
  expect(invoke).not.toHaveBeenCalled();
});

it.each([true,false])("ends a tool batch only when requested by the caller (%s)", async (end) => {
  const execute = vi.fn(async () => ({kind:"done" as const,ok:true,output:"done"}));
  const tool: CodingTool = {definition:{name:"test",description:"test",inputSchema:{}},execute};
  const ids = ["before","message","after"];
  const result = await executeToolBatch({} as CodingRuntime,ids.map(toolCallId=>({toolCallId,toolName:"test",input:{}})),
    {get:()=>tool},{assistantEntryId:"entry",endAfterTool:id=>end&&id==="message"});
  expect(execute).toHaveBeenCalledTimes(end?2:3);
  expect(result.completed.map(row=>[row.toolCallId,row.ok])).toEqual([["before",true],["message",true],["after",!end]]);
});
