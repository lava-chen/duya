import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir,mkdtemp,readFile,rm,writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join,resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { buildCodingGrants } from "@duya/agent-coding/permissions";
import { encodeCodingInput } from "@duya/agent-coding/presentation";
import { resolveKerneldBinary } from "@duya/client/host";
import { chromium } from "playwright";
import { createServer } from "vite";
import { preparePluginDev } from "../../../apps/desktop/scripts/prepare-plugin-dev.mjs";
import { insertMention, trimMentionDraft } from "@duya/plugin/session";

const scratch=await mkdtemp(join(tmpdir(),"duya-mentions-"));
const cwd=join(scratch,"project");
const dataDir=join(scratch,"kernel");
const token=randomBytes(32).toString("hex");
const release=Promise.withResolvers();
let daemon,host,server,browser;
async function until(label,condition){
  for(let i=0;i<160;i++){const result=await condition();if(result)return result;await delay(50);}
  throw new Error(`Timed out: ${label}`);
}
try {
  await mkdir(join(cwd,"docs"),{recursive:true});
  await mkdir(join(cwd,".duya","skills","review"),{recursive:true});
  await writeFile(join(cwd,"docs","rain.md"),"FILE_BODY_SENTINEL_DO_NOT_AUTO_READ");
  await writeFile(join(cwd,".duya","skills","review","SKILL.md"),"---\nname: review\n---\nVERIFIED_SKILL_BODY");
  daemon=spawn(resolveKerneldBinary(),["serve","--data-dir",dataDir,"--ws-listen","127.0.0.1:0","--ws-token-stdin"],{stdio:["pipe","ignore","inherit"]});
  daemon.stdin.end(token);
  await until("daemon startup",()=>readFile(join(dataDir,"kernel-endpoint.json"),"utf8").catch(()=>null));
  const requests=[];
  let paused=false;
  const invocationMarker=join(scratch,"unexpected-mcp-call");
  host=await preparePluginDev({dataDir,ephemeral:true,mcpServers:[{id:"github",enabled:true,startupPolicy:"eager",
    origin:{kind:"user"},transport:{type:"stdio",command:process.execPath,
      args:[fileURLToPath(new URL("./mcp.mjs",import.meta.url)),invocationMarker]}}],
    profiles:[{id:"default",protocol:"openai",upstreamModel:"fixture",baseUrl:"https://mentions-fixture.invalid/v1"}],
    fetchImpl:async (url,req)=>{
      assert.equal(new URL(url).hostname,"mentions-fixture.invalid");
      const body=JSON.parse(req.body);
      requests.push(body);
      if(!paused&&JSON.stringify(body.messages).includes("start-steer-fixture")){
        paused=true;
        await release.promise;
        return Response.json({choices:[{message:{content:null,tool_calls:[{id:"steer-listener",type:"function",
          function:{name:"read",arguments:JSON.stringify({path:"/workspace/docs/rain.md"})}}]},finish_reason:"tool_calls"}]});
      }
      return Response.json({choices:[{message:{content:"Done."},finish_reason:"stop"}]});
    },
  });
  const {actor_id}=await host.sessions.createSession({
    harnessSpec:{type:"template",name:"duya-coding"},protocol:"duya.coding/v1",
    mounts:[{virtual_path:"/workspace",host_path:cwd,mode:"read_write"}],
    grants:buildCodingGrants("ask"),
  });
  const sent=[];
  const commands=[];
  const send=async draft=>{
    sent.push(draft);
    await host.client.channels.send({actor_id,idempotency_key:`fixture:${sent.length}`,priority:"normal",
      payload:encodeCodingInput(draft.text,{mentions:draft.mentions})});
  };
  server=await createServer({configFile:false,css:{postcss:resolve("agents/coding")},server:{host:"127.0.0.1",port:0,watch:null},logLevel:"error"});
  await server.listen();
  browser=await chromium.launch({executablePath:process.env.DUYA_CHROME||undefined});
  const page=await browser.newPage();
  const errors=[];
  page.on("pageerror",error=>errors.push(error.message));
  await page.exposeFunction("deliver",send);
  await page.exposeFunction("runCommand",name=>{commands.push(name);});
  await page.addInitScript(actorId=>{window.fixture={actorId};},actor_id);
  await page.goto(new URL("/scripts/coding/mentions/index.html",server.resolvedUrls.local[0]).href);
  const field=page.getByRole("textbox",{name:"Composer"});
  await field.pressSequentially("/plugin");
  await page.getByRole("option",{name:/plugin:review/}).waitFor();
  await field.press("Enter");
  await until("plugin command dispatched",()=>commands.length===1);
  assert.equal(sent.length,0,"command must not be sent to the model");
  await field.pressSequentially("@ra");
  await page.getByRole("option",{name:/@rain.md/}).waitFor();
  await field.press("Enter");
  const chip=page.getByRole("button",{name:"Remove reference @rain.md"});
  await chip.waitFor();
  await chip.click();
  await chip.waitFor({state:"detached"});
  await field.press("Control+z");
  await chip.waitFor();
  const copied=await field.evaluate(node=>{
    node.setSelectionRange(0,node.value.length);
    const clipboardData=new DataTransfer();
    node.dispatchEvent(new ClipboardEvent("copy",{bubbles:true,cancelable:true,clipboardData}));
    return Object.fromEntries([...clipboardData.types].map(type=>[type,clipboardData.getData(type)]));
  });
  assert(copied["application/x-duya-mention-draft+json"]);
  await field.fill("中文 ");
  await field.evaluate((node,fields)=>{
    const clipboardData=new DataTransfer();
    for(const [type,value] of Object.entries(fields)) clipboardData.setData(type,value);
    node.setSelectionRange(node.value.length,node.value.length);
    node.dispatchEvent(new ClipboardEvent("paste",{bubbles:true,cancelable:true,clipboardData}));
  },copied);
  await chip.waitFor();
  await field.press("End");
  await field.pressSequentially("please check");
  await field.press("Enter");
  await until("file mention admitted to the model",()=>requests.length>0);
  assert.match(JSON.stringify(requests[0]),/\/workspace\/docs\/rain\.md/);
  assert.doesNotMatch(JSON.stringify(requests[0]),/FILE_BODY_SENTINEL/);
  assert.equal(sent[0].mentions[0].target.scope,actor_id);
  const entries=async()=> (await host.client.actors.entries({actor_id,limit:200})).entries;
  async function committed(text) {return (await entries()).find(e=>e.kind==="conversation.user_msg"&&JSON.stringify(e.data.content).includes(text));}
  assert.match(sent[0].text,/please check/);
  const restored=await until("binding persisted in the Kernel transcript",()=>committed("please check"));
  assert.deepEqual(restored.data.mentions,sent[0].mentions);
  await send({text:"Literal @rain.md",mentions:[]});
  await until("ordinary @ text reached the model",()=>requests.some(req=>JSON.stringify(req).includes("Literal @rain.md")));
  assert(!("mentions" in (await committed("Literal @rain.md")).data));
  const reference=(kind,id,scope)=>trimMentionDraft(insertMention({text:"@",mentions:[]},0,1,{label:kind,target:{kind,id,scope}}));
  await send(reference("skill","/workspace/.duya/skills/review/SKILL.md",actor_id));
  await until("selected skill reached the model",()=>requests.some(req=>JSON.stringify(req).includes("VERIFIED_SKILL_BODY")));
  await send(reference("mcp_server","github"));
  await until("registered MCP namespace was presented without invoking it",()=>requests.some(req=>
    JSON.stringify(req.messages).includes("then use call_capability")));
  await assert.rejects(readFile(invocationMarker), {code:"ENOENT"});
  const sentBefore=requests.length;
  await send(reference("file","/workspace/docs/rain.md","actor_other"));
  await until("wrong actor scope rejected",async()=> (await entries()).find(e=>e.data?.detail?.code==="INVALID_MENTION"));
  await delay(250);
  assert.equal(requests.length,sentBefore,"a cross-session binding must not reach the model");
  await send({text:"start-steer-fixture",mentions:[]});
  await until("model is in flight",()=>paused);
  const initial=await committed("start-steer-fixture");
  const followup=reference("file","/workspace/docs/rain.md",actor_id);
  await host.client.channels.send({actor_id,idempotency_key:"steer-fixture",priority:"steer",
    payload:encodeCodingInput(followup.text,{steer:true,expectedTurnId:initial.data.turnId,mentions:followup.mentions})});
  release.resolve();
  const steer=await until("steer persisted with a binding",async()=> (await entries())
    .find(e=>e.data?.isSteer&&e.data?.turnId===initial.data.turnId));
  assert.deepEqual(steer.data.mentions,followup.mentions);
  const trigger=page.getByRole("button",{name:"Add context"});
  const panel=page.locator(".duya-composer-palette");
  const checkPanel=async preferred=>{
    await panel.waitFor();
    const options=await panel.boundingBox();
    const card=await field.evaluate(node=>{const r=node.parentElement.getBoundingClientRect();return {x:r.x,width:r.width};});
    const viewport=page.viewportSize();
    assert(Math.abs(options.x-card.x)<=2&&Math.abs(options.width-card.width)<=2,"picker should align to the full input card");
    assert(options.y>=0&&options.y+options.height<=viewport.height,"picker must remain in view");
    assert((await panel.getAttribute("data-placement")).startsWith(preferred));
  };
  const capture=async(name)=>{
    if(!process.env.DUYA_PALETTE_CAPTURE)return;
    const menu=await panel.boundingBox();
    const card=await field.evaluate(node=>{const r=node.parentElement.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height};});
    const left=Math.max(0,Math.min(menu.x,card.x)-12),top=Math.max(0,Math.min(menu.y,card.y)-12);
    const right=Math.min(page.viewportSize().width,Math.max(menu.x+menu.width,card.x+card.w)+12);
    const bottom=Math.min(page.viewportSize().height,Math.max(menu.y+menu.height,card.y+card.h)+12);
    await page.screenshot({path:`${process.env.DUYA_PALETTE_CAPTURE}-${name}.png`,clip:{x:left,y:top,width:right-left,height:bottom-top}});
  };
  const triggerStyle=await trigger.evaluate(node=>{
    const style=getComputedStyle(node);
    return {radius:style.borderRadius,width:style.width,height:style.height};
  });
  assert.equal(triggerStyle.radius,"50%","the composer trigger keeps its original shape");
  assert.equal(triggerStyle.width,triggerStyle.height,"the composer trigger keeps its original proportions");
  await trigger.click();
  const search=page.getByRole("textbox",{name:"Search context"});
  await search.waitFor();
  assert(await search.evaluate(node=>document.activeElement===node),"search is focused on opening");
  await checkPanel("top");
  const density=await panel.evaluate(node=>{
    const style=getComputedStyle(node);
    return {radius:style.borderRadius,row:node.querySelector(".duya-composer-palette-row").getBoundingClientRect().height,
      expected:parseFloat(style.getPropertyValue("--duya-row-height")),
      sharedMenu:node.classList.contains("duya-menu")};
  });
  assert(density.sharedMenu && Math.abs(density.row-density.expected)<1,
    "composer menu rows use the original shared menu density");
  await capture("compact");
  await search.fill("rev");
  await page.getByRole("option",{name:/review.*SKILL/}).waitFor();
  await search.fill("");
  await page.getByRole("button",{name:"MCP",exact:true}).click();
  const mcpSearch=page.getByRole("textbox",{name:"Search MCP"});
  await mcpSearch.waitFor();
  await page.getByRole("button",{name:/notion.*Not mounted/}).isDisabled().then(value=>assert(value));
  await page.getByRole("button",{name:/retired.*Disabled/}).isDisabled().then(value=>assert(value));
  await mcpSearch.press("Escape");
  await search.waitFor();
  await page.getByRole("button",{name:"MCP",exact:true}).click();
  await mcpSearch.fill("git");
  await mcpSearch.press("Enter");
  await page.getByRole("button",{name:"Remove reference @github"}).waitFor();
  await trigger.click();
  await page.getByRole("button",{name:"MCP",exact:true}).click();
  await page.getByRole("button",{name:"Manage",exact:true}).click();
  await until("shared plugin management action",()=>commands.includes("manage"));
  const expanded=new URL(page.url());
  expanded.searchParams.set("expanded","1");
  await page.setViewportSize({width:380,height:620});
  await page.goto(expanded.href);
  await trigger.click();
  await checkPanel("bottom");
  await page.getByRole("button",{name:"MCP",exact:true}).click();
  await capture("expanded");
  await page.getByRole("button",{name:"Back to context"}).click();
  await search.press("Escape");
  assert(await trigger.evaluate(node=>document.activeElement===node),"closing restores focus");
  expanded.searchParams.set("theme","dark");
  await page.goto(expanded.href);
  await trigger.click();
  await checkPanel("bottom");
  await page.getByRole("button",{name:"MCP",exact:true}).click();
  assert.equal(await panel.evaluate(node=>getComputedStyle(node).colorScheme),"dark");
  await capture("dark");
  const blank=new URL("/scripts/coding/mentions/index.html?newChat",server.resolvedUrls.local[0]);
  await page.goto(blank.href);
  const firstMessage=page.getByRole("textbox",{name:"Message input"});
  await firstMessage.waitFor();
  const geometry = () => firstMessage.evaluate(node => {
    const card=node.parentElement;
    const field=node.getBoundingClientRect();
    const send=card.querySelector('button[type="submit"]').getBoundingClientRect();
    return {variant:node.closest("form").dataset.variant, height:card.getBoundingClientRect().height,
      offset:Math.abs(field.top+field.height/2-send.top-send.height/2)};
  });
  const compact = await geometry();
  assert.equal(compact.variant,"compact");
  assert(compact.offset<1,"single-line draft stays vertically centered");
  assert.equal(await page.getByRole("button",{name:"Plan",exact:true}).count(),0);
  await firstMessage.fill("First line\nSecond line");
  const multiline = await geometry();
  assert.equal(multiline.variant,"multiline");
  assert(multiline.height>compact.height,"draft expands only after text needs another line");
  await firstMessage.fill("");
  assert.equal((await geometry()).height,compact.height,"clearing returns to original height");
  const heading=page.getByRole("heading",{name:"What would you like to do?",level:1});
  await heading.waitFor();
  const sidebarToggle=page.getByRole("button",{name:"Toggle sidebar"});
  if (await sidebarToggle.getAttribute("aria-expanded")==="true") await sidebarToggle.click();
  for (const [width,height] of [[380,420],[1200,800]]) {
    await page.setViewportSize({width,height});
    const position=await firstMessage.evaluate(node=>{
      const form=node.closest("form");
      const group=form.parentElement;
      const dock=group.parentElement;
      const dockRect=dock.getBoundingClientRect(), groupRect=group.getBoundingClientRect();
      const css=getComputedStyle(dock);
      const top=dockRect.top+parseFloat(css.paddingTop);
      const bottom=dockRect.bottom-parseFloat(css.paddingBottom);
      const position=(groupRect.top-top)/(bottom-top-groupRect.height);
      return {position, top, dockBottom:bottom, group:groupRect.toJSON(), tracks:css.gridTemplateRows, bottom:groupRect.bottom, headingAbove:group.querySelector("h1").getBoundingClientRect().bottom<form.getBoundingClientRect().top};
    });
    assert(Math.abs(position.position-0.618)<0.01,`spare height follows the golden split: ${JSON.stringify(position)}`);
    assert(position.bottom<height && position.headingAbove,"the title and composer remain visible as a group");
  }
  for (const theme of ["light","dark"]) {
    await page.mouse.move(1190,10);
    blank.searchParams.set("theme",theme);
    await page.goto(blank.href);
    await heading.waitFor();
    if (await sidebarToggle.getAttribute("aria-expanded")==="false") await sidebarToggle.click();
    await page.mouse.move(1190,10);
    const read=page.getByRole("button",{name:"Read session",exact:true}).getByText("Read session");
    const unread=page.getByRole("button",{name:"Unread session",exact:true}).getByText("Unread session");
    const color=locator=>locator.evaluate(node=>getComputedStyle(node).color);
    const newChatButton=page.getByRole("button",{name:"New chat",exact:true});
    const fill=await newChatButton.evaluate(node=>getComputedStyle(node).backgroundColor);
    assert.notEqual(fill,"rgba(0, 0, 0, 0)","New chat has a persistent button fill");
    assert.notEqual(await color(read),await color(heading),"read sidebar titles are visually quieter than content");
    assert.equal(await color(unread),await color(heading),"unread status still uses the prominent color");
    await read.hover();
    assert.equal(await color(read),await color(heading),"hovered sidebar titles return to the prominent color");
    if (process.env.DUYA_PALETTE_CAPTURE) await page.screenshot({path:`${process.env.DUYA_PALETTE_CAPTURE}-welcome-${theme}.png`});
  }
  const scrollPage=new URL("/scripts/coding/mentions/index.html?scroll",server.resolvedUrls.local[0]);
  for (const theme of ["light","dark"]) {
    scrollPage.searchParams.set("theme",theme);
    await page.goto(scrollPage.href);
    const viewport=page.locator("[data-duya-conversation-scroll]");
    const down=page.getByRole("button",{name:"Scroll to bottom",exact:true});
    const editor=page.getByRole("textbox",{name:"Message input"});
    const composerBefore=await editor.boundingBox();
    const viewportBefore=await viewport.boundingBox();
    assert(await viewport.evaluate(node=>node.scrollHeight>node.clientHeight*2));
    await viewport.evaluate(node=>{node.scrollTop=20;});
    await down.waitFor();
    assert.deepEqual(await editor.boundingBox(),composerBefore,"scroll control must not move the composer");
    assert.deepEqual(await viewport.boundingBox(),viewportBefore,"scroll control must not shrink the conversation");
    const overlay=await down.evaluate(button=>{
      const wrapper=button.parentElement, scroller=wrapper.previousElementSibling;
      const rect=button.getBoundingClientRect(), box=scroller.getBoundingClientRect();
      const y=rect.top+rect.height/2;
      return {transparent:getComputedStyle(wrapper).backgroundColor==="rgba(0, 0, 0, 0)",
        overlayOnMessages:rect.bottom<box.bottom,
        bothSidesClickable:[rect.left-28,rect.right+28].every(x=>scroller.contains(document.elementFromPoint(x,y)))};
    });
    assert.deepEqual(overlay,{transparent:true,overlayOnMessages:true,bothSidesClickable:true});
    await down.click();
    await down.waitFor({state:"detached"});
    assert(await viewport.evaluate(node=>node.scrollHeight-node.scrollTop-node.clientHeight<2));
  }
  await page.goto(new URL("/scripts/coding/mentions/index.html?subagent",server.resolvedUrls.local[0]).href);
  const parentReport=page.locator('[data-duya-timeline="parent-fixture"]').locator("[data-duya-subagent-report]");
  await parentReport.getByText("From Composer reviewer",{exact:true}).waitFor();
  await parentReport.getByText("Check the MCP picker",{exact:true}).waitFor();
  await parentReport.getByRole("button",{name:"Open Composer reviewer child session"}).click();
  const transcript=page.getByRole("region",{name:"Subagent transcript"});
  await transcript.getByText("The picker reuses shared menu styles.",{exact:true}).waitFor();
  assert.equal(await transcript.getByText("The picker reuses shared menu styles.",{exact:true}).count(),1);
  assert(!/child_actor_id|coding\.subagent_result/.test(await transcript.innerText()));
  await transcript.getByRole("button",{name:"Back to background tasks"}).click();
  await page.getByRole("region",{name:"Background tasks"}).getByText("Composer reviewer",{exact:true}).waitFor();
  assert.deepEqual(errors,[]);
  console.log("Chromium + Fedora Kernel: plugin slash dispatch, file pick/undo and structured clipboard, stable offsets, persisted references, explicit skill, MCP intent without a tool call, plain @ text, wrong-session rejection, in-flight steer, full-width context and MCP subpages passed.");
} finally {
  release.resolve();
  await browser?.close();await server?.close();await host?.dispose();
  if(daemon?.pid&&daemon.exitCode===null&&daemon.signalCode===null){const exited=once(daemon,"exit");daemon.kill("SIGTERM");await exited;}
  await rm(scratch,{recursive:true,force:true});
}
