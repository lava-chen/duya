// Prediction-only synthetic GUI benchmark. No desktop capture or execution.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { runDexterSmoke, wireSocket } from "../../packages/ai/src/testing/dexter/real-smoke.mjs";
import { decodeDexterReply } from "../../packages/ai/dist/providers/dexter/protocol.js";
import { DexterPredictionEpisode } from "../../packages/ai/dist/providers/dexter/session.js";

const [outArg, source, python, checkpoint, planPath] = process.argv.slice(2);
if (!outArg || !source || !python || !checkpoint) throw new Error("usage: accuracy.mjs <output-dir> <source> <python> <checkpoint>");
const out = resolve(outArg);
mkdirSync(out,{recursive:true,mode:0o700});
const W = 1024, H = 768;
const labels = ["Search projects", "Project title", "Save draft", "Cancel"];
const areas = [[126,202,330,42],[566,202,330,42],[126,483,145,39],[751,483,145,39]];
const startPoints = [[110,630],[900,625],[480,325]];
const trials = [];
for (let repeat=0;repeat<2;repeat++) for(let i=0;i<4;i++) trials.push({i,repeat});
for(let i=0;i<2;i++) trials.push({i,repeat:2, absent:true});
let plan;
if (planPath) {
  plan = JSON.parse(readFileSync(planPath,"utf8"));
  if (plan.stage!=="generation_vision" || plan.fixture!==5 || typeof plan.label!=="string"
    || !["LEFT","RIGHT"].includes(plan.side) || !Number.isFinite(plan.wall_ms) || plan.wall_ms<0
    || plan.physical_actions!==0) throw new Error("Invalid visual plan receipt");
  const i=labels.findIndex(label=>label.toLowerCase()===plan.label.toLowerCase());
  if (i<0) throw new Error("Unknown plan label");
  trials.splice(0,trials.length,{i,repeat:1});
}
function scene(t) {
  return areas.map((r,j) => ({r,label:labels[t.repeat===1 ? (j+1)%4 : j]}))
    .filter(v=>!t.absent || v.label!==labels[t.i]);
}
function render(t) {
  const parts=scene(t).map(({r:[x,y,w,h],label})=> `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="7" fill="${label==="Save draft"?"#5538a6":"#ffffff"}" stroke="#b4baca"/><text x="${x+14}" y="${y+25}" font-size="15" fill="${label==="Save draft"?"white":"#303749"}">${label}</text>`).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" font-family="Liberation Sans"><rect width="1024" height="768" fill="#eef0f4"/><rect x="70" y="75" width="884" height="608" rx="15" fill="#fbfcff" stroke="#d7dbe4"/><rect x="71" y="90" width="882" height="34" fill="#e3e6ee"/><text x="105" y="112" font-size="14" fill="#2c3040">Duya Live · QA fixture</text><text x="126" y="164" font-size="25" fill="#232734">Project settings</text><path d="M126 444H896" stroke="#e5e7ee"/>${parts}</svg>`;
}
function jpeg(svg) {
  const r = spawnSync("magick",["svg:-","-quality","92","jpeg:-"],{input:svg,timeout:4000,maxBuffer:512*1024});
  if(r.status!==0 || !r.stdout?.length) throw new Error("fixture image conversion failed");
  return r.stdout;
}
function hit(p,r) {return !!r&&p[0]>=r[0]&&p[0]<r[0]+r[2]&&p[1]>=r[1]&&p[1]<r[1]+r[3];}
function dist(p,r){return r ? Math.hypot(p[0]-(r[0]+r[2]/2),p[1]-(r[1]+r[3]/2)) : null;}
const point=(x,y)=>[Math.max(0,Math.min(W-1,Math.round(x*W))),Math.max(0,Math.min(H-1,Math.round(y*H)))];
for(const [n,t] of trials.entries()) writeFileSync(resolve(out,`scene-${n+1}.jpg`),jpeg(render(t)));
async function probe(port,key) {
  const wire=wireSocket(port,key);
  const session=new DexterPredictionEpisode(bytes=>wire.socket.send(bytes));
  const accept=async(type,predicate=()=>true,ms=30_000)=>{
    const deadline=AbortSignal.timeout(ms);
    for(let i=0;i<120;i++){
      const bytes=await wire.next(deadline);
      const reply=decodeDexterReply(bytes);
      const accepted=session.receive(bytes);
      if(reply.type===type&&predicate(reply,accepted)) return {reply,bytes};
    }
    throw new Error(`Expected ${type}`);
  };
  const results=[];
  try {
    await wire.open();
    session.configure("linux");
    const config=await accept("server_config");
    const rect={x:0,y:0,w:W,h:H};
    let capture;
    session.setView(rect,rect,r=>{
      capture=r;
      if(r.x!==0||r.y!==0||r.w!==W||r.h!==H) throw new Error("Unexpected capture geometry");
      return jpeg(render(trials[0]));
    });
    await accept("view_set");
    const began=performance.now();
    await accept("warmup_done",undefined,120000);
    const warmup=performance.now()-began;
    let prev, previousRaw;
    for(const [n,t] of trials.entries()) {
      const episode=`qa_${n+1}`;
      const label=labels[t.i];
      const objective=t.i<2?"Click the text field with placeholder":"Click the button labeled";
      const instruction=`${objective} "${label}"${plan ? " on the "+plan.side.toLowerCase()+" side" : ""}.`;
      if(prev) {
        session.reset(episode,instruction);
        if(session.receive(previousRaw)) throw new Error("Stale result accepted during reset");
        await accept("session_ended",r=>r.session_id===prev);
      } else session.begin(episode,instruction);
      await accept("session_ready",r=>r.session_id===episode);
      const layout=scene(t);
      const target=layout.find(x=>x.label===label)?.r;
      const start=startPoints[(t.i+t.repeat)%startPoints.length];
      const base=render(t);
      let xy=start.slice(), button=0, firstPress=null;
      const trace=[], chunks=[];
      for(let frame=1;frame<=29;frame+=4) {
        const img=jpeg(base);
        const started=performance.now();
        session.submit({frame:img,state:[xy[0]/W,xy[1]/H,button,0,0],frameId:frame,timeSeconds:frame/config.reply.controlHz,request:true});
        if(frame===1&&previousRaw&&session.receive(previousRaw)) throw new Error("Prior episode accepted with current request pending");
        const {reply,bytes}=await accept("actions",(r,a)=>!!a&&r.session_id===episode&&r.read_frame_id===frame);
        previousRaw=bytes;
        if(session.receive(bytes)) throw new Error("Duplicate accepted");
        chunks.push({frame,ms:+(performance.now()-started).toFixed(1),inference_ms:reply.inference_ms,first_frame_id:reply.first_frame_id,rows:reply.rows.length});
        for(const [x,y,left] of reply.rows) {
          xy=point(x,y);
          const down=+(left>0.5);
          const at={xy,frame,down};
          trace.push(at);
          if(down&&!button&&!firstPress) firstPress={...at,correct:hit(xy,target),element:layout.find(v=>hit(xy,v.r))?.label??null};
          button=down;
        }
        if(firstPress) break;
      }
      const result={trial:n+1,label,absent:!!t.absent,target:target??null,start,initial_error_px:dist(start,target),first_chunk_last_px:trace[chunks[0].rows-1].xy,first_chunk_hit:trace.slice(0,chunks[0].rows).some(q=>hit(q.xy,target)),reached:trace.some(q=>hit(q.xy,target)),final_error_px:dist(xy,target),first_press:firstPress,chunks,trace};
      const overlays=`<polyline points="${[start,...trace.map(q=>q.xy)].map(q=>q.join(",")).join(" ")}" fill="none" stroke="#ed6500" stroke-width="3"/><circle cx="${xy[0]}" cy="${xy[1]}" r="6" fill="#ed6500"/>`;
      writeFileSync(resolve(out,`trace-${n+1}.svg`), base.replace("</svg>",overlays+"</svg>"));
      results.push(result);
      console.log(JSON.stringify({stage:"trial",...result,trace:undefined}));
      prev=episode;
    }
    const observations={stage:"accuracy",capture,control_hz:config.reply.controlHz,warmup_ms:warmup,trials:results,generation_plan:plan ? {modelId:plan.modelId,fixture:plan.fixture,label:plan.label,side:plan.side,vision_ms:plan.wall_ms} : null,physical_actions:0,duplicate_and_previous_episode_rejected:true};
    writeFileSync(resolve(out,"accuracy.json"),JSON.stringify(observations,null,2)+"\n");
    return {...observations,trials:results.length};
  } finally {session.close();wire.socket.close();}
}
await runDexterSmoke(["--run",source,python,checkpoint],"red",probe);
