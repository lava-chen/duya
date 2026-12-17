// One bounded real Generation request with a synthetic fixture. No model-driven execution.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ModelRuntime } from "@duya/ai";
import { FileAccountStore } from "../../packages/client/dist/host/account-store.js";

const [dir, dataDir] = process.argv.slice(2);
if (!dir || !dataDir) throw new Error("usage: vision-qa.mjs <generated-fixture-dir> <duya-data-dir>");
const image=readFileSync(resolve(dir,"scene-5.jpg"));
if(image.length>128_000) throw new Error("Fixture too large");
const providerId="openai-codex", modelId="gpt-6-luna", endpoint="https://chatgpt.com/backend-api";
const existing=new FileAccountStore(dataDir);
let stage="account";
const start=performance.now();
let record;
try {
  const accounts=(await existing.list()).filter(a=>a.providerId===providerId&&a.status==="ready");
  if(accounts.length!==1) throw new Error("expected exactly one ready account");
  const {accountId}=accounts[0];
  const runtime=new ModelRuntime({
    read:id=>id===accountId ? existing.read(id) : Promise.resolve(undefined),
    modify:()=>Promise.reject(new Error("Read-only QA")),delete:()=>Promise.reject(new Error("Read-only QA")),
  });
  stage="model_call";
  const res=await runtime.complete({id:"live-synthetic-vision-qa",accountId,providerId,modelId,baseUrlOverride:endpoint},
    {messages:[{role:"user",content:[
      {type:"text",text:'You are choosing a UI target in this synthetic screenshot. Choose the field used to find existing projects. Return a single line LABEL + SIDE separated by |, with its exact visible label and LEFT or RIGHT for its position. No Markdown.'},
      {type:"image",url:`data:image/jpeg;base64,${image.toString("base64")}`,mimeType:"image/jpeg"},
    ]}],maxTokens:256,reasoningEffort:"low"}, {signal:AbortSignal.timeout(50_000),requiredModelEndpoint:endpoint});
  stage="finite_output";
  const answer=res.content.filter(v=>v.type==="text").map(v=>v.text).join("").trim();
  const parsed=/^(Search projects|Project title|Save draft|Cancel)\s*\|\s*(LEFT|RIGHT)$/iu.exec(answer);
  if(!parsed) throw new Error("Response outside finite QA candidates");
  record={stage:"generation_vision",modelId,fixture:5,label:parsed[1],side:parsed[2].toUpperCase(),target_correct:parsed[1].toLowerCase()==="search projects"&&parsed[2].toUpperCase()==="RIGHT",wall_ms:Math.round(performance.now()-start),physical_actions:0};
} catch (e) {
  record={stage,outcome:"failed",modelId,code:e?.code??"unclassified",wall_ms:Math.round(performance.now()-start),physical_actions:0};
  process.exitCode=2;
}
writeFileSync(resolve(dir,"generation.json"),JSON.stringify(record,null,2)+"\n",{mode:0o600});
console.log(JSON.stringify(record));
