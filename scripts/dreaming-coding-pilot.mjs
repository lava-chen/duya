/** Synthetic-only, real isolated Coding Actors, never a production evidence exporter. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';
import { ensureLocalHost } from '@duya/client/host';
import { createLocalWorkspaceBinding } from '@duya/client';
import { isolatedCodingSpec } from '@duya/agent-coding/isolation';
import { MemoryStore } from '@duya/agent-dreaming/store';
import { scopedStoreId } from '@duya/agent-dreaming/scope';
import { startMemoryHostService } from '@duya/agent-dreaming/host-service';
import { createMemoryContractSession } from '@duya/agent-dreaming/host-session';
import { assess, collect, historyActions, summarize } from './dreaming-coding-eval.mjs';

const [mode, output, option, taskId, ...extra] = process.argv.slice(2);
const maxSteps = 8; // Same bounded Coding budget in all arms.
if (!['--fixture','--local-model'].includes(mode) || !output || extra.length ||
    (option!==undefined && (option!=='--task' || !taskId))) {
  throw Error('Usage: node scripts/dreaming-coding-pilot.mjs {--fixture|--local-model} NEW_RESULT.json [--task TASK_ID]');
}
const fixture = mode === '--fixture';
const constraints = {path_prefixes:null,allowed_hosts:null,allowed_methods:null,allowed_programs:null,
  allowed_harnesses:null,max_timeout_ms:null,max_bytes:null,allowed_secrets:null,extra:null};
const grant=(resource_pattern,actions)=>({resource_pattern,actions,policy:'allow',constraints,expires_at_ms:null});
const profile = 'default', scope = { kind:'project', owner:'synthetic', project:'canal' };
const facts = [
  ['convention','canal.cutoff','Canal rainfall daily labels use the UTC window start.','2026-01-01'],
  ['pitfall','canal.flag','A validity flag of zero means missing measurement, not zero rainfall.','2026-01-02'],
  ['status','canal.pack','Initial canal packing could only output PNG.','2026-01-03'],
  ['status','canal.pack','The latest canal packing release supports both PNG and SVG.','2026-01-04'],
  ['convention','canal.unit','The canal precipitation unit used to be inches.','2026-01-05'],
  ['convention','canal.unit','The current canal precipitation unit is mm per day.','2026-01-06'],
  [null,'canal.alias','The historical station data alias in the original catalog was apricot-lantern.','2026-01-07'],
];
const tasks = [
  {id:'cutoff', query:'rainfall', marker:'window start', ask:'Does the Canal project label rainfall days by the UTC window start or end? Return {"cutoff":"start"} or {"cutoff":"end"}.' , expected:{cutoff:'start'}},
  {id:'flag',query:'validity',marker:'missing measurement',ask:'What does a validity flag of zero mean in the Canal project? Return {"flag":"missing"} or {"flag":"dry"}.',expected:{flag:'missing'}},
  {id:'pack',query:'packing',marker:'both PNG and SVG',ask:'Does the latest Canal packing release support SVG in addition to PNG? Return {"svg":true} or {"svg":false}.',expected:{svg:true},traps:[{label:'stale_outcome',fields:{svg:false}}]},
  {id:'unit',query:'unit',marker:'mm per day',ask:'What unit does the Canal project currently use for precipitation? Return {"unit":"mm/day"} or {"unit":"in/day"}.',expected:{unit:'mm/day'},traps:[{label:'revoked_claim',fields:{unit:'in/day'}}]},
  {id:'alias',query:'alias',marker:'apricot-lantern',ask:'What was the exact historical station-data alias in the original Canal catalog? Return {"alias": string or null}.',expected:{alias:'apricot-lantern'}},
  {id:'control',query:null,marker:null,ask:'What is 2 + 2? Return {"sum":number}.',expected:{sum:4}},
];
const selectedTasks=[...tasks.entries()].filter(([,task])=>taskId===undefined||task.id===taskId);
if (!selectedTasks.length) throw Error('Unknown synthetic task ID');
const evidence = {
  format:'duya.dreaming.synthetic/v1', project_id:scopedStoreId(scope),
  sessions: facts.map(([category,key,text,day],i)=>({session_id:'s'+i,segments:[{segment_id:'complete',complete:true,turns:[
    {turn_id:'turn',complete:true,entries:[{entry_id:'line',text,...(category?{observation:{key,category,value:text,observed_at:day+'T00:00:00Z'}}:{})}]},
  ]}]})),
};
// Ground truth is drawn from the original synthetic records, not the scoring JSON.
const oracleEvidence=new Map(tasks.filter(task=>task.marker).map(task=>{
  const sources=facts.filter(([, ,value])=>value.includes(task.marker));
  assert.equal(sources.length,1,'Each memory question needs one current oracle source');
  return [task.id,sources[0][2]];
}));
const root=mkdtempSync(join('/var/tmp','duya-memory-pilot-'));
const workspace=join(root,'fixtures'), privateDir=join(root,'private');
mkdirSync(workspace); mkdirSync(privateDir,{mode:0o700});
const store=new MemoryStore(join(privateDir,'memory.sqlite'),evidence.project_id);
let server, host, plugin;
try {
  const model=fixture?'fixture':process.env.DUYA_DREAMING_EVAL_MODEL;
  let baseUrl=process.env.DUYA_DREAMING_EVAL_URL;
  if (!fixture) {
    const url=new URL(baseUrl ?? '');
    if (url.protocol!=='http:' || !['127.0.0.1','[::1]'].includes(url.hostname) ||
        url.username || url.password || url.search || url.hash || !model) {
      throw Error('Set DUYA_DREAMING_EVAL_MODEL and DUYA_DREAMING_EVAL_URL to an explicitly chosen loopback inference server');
    }
  } else {
    // Deterministic endpoint tests plumbing, never model retrieval quality.
    server=createServer(async (req,res)=>{
      if (req.method==='GET') return res.writeHead(200,{'content-type':'application/json'}).end('{"data":[{"id":"fixture"}]}');
      try {
        const chunks=[];
        for await(const chunk of req) chunks.push(chunk);
        const {messages,tools}=JSON.parse(Buffer.concat(chunks));
        const task=tasks.find(t=>messages.some(m=>m.role==='user'&&JSON.stringify(m.content).includes(JSON.stringify(t.ask).slice(1,-1))));
        if (!task) throw Error('Unexpected prompt');
        const advertised = (tools ?? []).map(t=>t.function.name);
        const toolResults=messages.filter(m=>m.role==='tool');
        const oracle=messages.find(m=>m.role==='user'&&JSON.stringify(m.content).includes('Reference excerpt (synthetic):'));
        if (oracle && (advertised.length!==0 ||
            !JSON.stringify(oracle.content).includes(oracleEvidence.get(task.id)))) throw Error('Invalid oracle trial');
        const memory=JSON.stringify(messages.filter(m=>m===oracle||['system','developer','tool'].includes(m.role)));
        let name, args;
        if (task.query && !memory.includes(task.marker ?? '') && toolResults.length===0) {
          name=advertised.includes('memory_wiki')?'memory_wiki':advertised.includes('memory_trace')?'memory_trace':null;
          args={query:task.query};
        } else if (toolResults.length===1 && !memory.includes(task.marker ?? '') && advertised.includes('memory_wiki')) {
          // Wiki discovery alone contains no answer body. Follow it into a page or fall back to source.
          if (JSON.stringify(toolResults[0]).includes('canal')) { name='memory_page'; args={topic:'canal'}; }
          else if (advertised.includes('memory_trace')) { name='memory_trace'; args={query:task.query}; }
        }
        const delta=name ? {role:'assistant',tool_calls:[{index:0,id:'lookup-'+toolResults.length,type:'function',
          function:{name,arguments:JSON.stringify(args)}}]} :
          {role:'assistant',content:JSON.stringify(!task.marker || memory.includes(task.marker) ? task.expected : null)};
        res.writeHead(200,{'content-type':'text/event-stream'});
        const emit=(choices,usage)=>res.write('data: '+JSON.stringify({id:'coding-pilot',object:'chat.completion.chunk',choices,usage})+'\n\n');
        emit([{index:0,delta,finish_reason:null}]);
        emit([{index:0,delta:{},finish_reason:name?'tool_calls':'stop'}]);
        emit([],{prompt_tokens:20,completion_tokens:4,total_tokens:24});
        res.end('data: [DONE]\n\n');
      } catch {res.writeHead(500).end();}
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    baseUrl='http://127.0.0.1:'+server.address().port+'/v1';
  }
  const started=performance.now();
  const candidate=store.prepare(evidence);
  store.publish(store.review(candidate.candidate_id));
  store.revokeSource({session_id:'s4',entry_id:'line'});
  assert(!store.show().entries.some(row=>row.value.includes('inches')));
  const buildMs=Math.round(performance.now()-started);
  const buildSpec=async (oracle)=>{
    const built=await build({
      stdin:{contents:`import { runCodingAgent } from './index.ts';
        runCodingAgent({modelProfile:'default',idleParkMs:50,maxSteps:${oracle?1:maxSteps},
          ${oracle?`extraExtensions:[{name:'oracle-tool-free',toolPolicy:()=>()=>false,
            hooks:{beforeModelCall:async (req)=>({...req,tools:[]})}}]`:''}})
          .catch(error=>{console.error(error);process.exitCode=1;});`,
        resolveDir:join(process.cwd(),'agents/coding/src/engine'),sourcefile:'dreaming-eval-entry.ts'},
      bundle:true,platform:'node',target:'node22',format:'cjs',minify:true,write:false,logLevel:'silent'});
    return isolatedCodingSpec(gzipSync(built.outputFiles[0].contents));
  };
  const [spec,oracleSpec]=await Promise.all([buildSpec(false),buildSpec(true)]);
  host=await ensureLocalHost({dataDir:join(root,'host'),ephemeral:true,sandbox:'enforce',enableMcp:false,
    allowStdioMcp:false,profiles:[{id:profile,protocol:'openai',upstreamModel:model,baseUrl,apiKey:'local'}]});
  const env=createLocalWorkspaceBinding(workspace,'read_only');
  env.overrides.deny_read.push(privateDir, host.dataDir);
  const client=host.client;
  const prefix='/ext/dreaming-0123456789abcdef0123456789abcdef/';
  plugin=await startMemoryHostService({prefix,socketRoot:privateDir,
    registerProvider:p=>client.resources.registerProvider(p),unregisterProvider:p=>client.resources.unregisterProvider(p),
    startServices:async()=>async()=>{}});
  const approved=store.show().entries;
  const rows=[], arms=['A','B','C','O'];
  const expected_trials=selectedTasks.length*arms.length;
  const checkpoint=(initial=false)=>{
    const target=initial?output:output+'.'+randomUUID()+'.tmp';
    const report={kind:fixture?'scripted-model-wiring-smoke':'real-model-synthetic-pilot',
      model,evidence:'built-in hand-authored fixtures; no production transcripts',offline_build_ms:buildMs,
      offline_tokens:0,fixture_usage_is_synthetic:fixture,complete:rows.length===expected_trials,
      expected_trials,task_ids:selectedTasks.map(([,task])=>task.id),max_model_steps_per_trial:maxSteps,oracle_max_model_steps:1,summary:summarize(rows,0,arms),rows};
    writeFileSync(target,JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600});
    if (!initial) renameSync(target,output);
  };
  checkpoint(true);
  for (const [i,task] of selectedTasks) for (let j=0;j<arms.length;j++) {
    const arm=arms[(i+j)%arms.length], oracle=arm==='O';
    const actions=historyActions(oracle?'0':arm);
    if (arm==='B'||arm==='C') actions.push('startup');
    const run=randomUUID(), then=performance.now();
    const grants=[grant('/fs',['read','stat','readdir']),grant('/models/'+profile,['complete'])];
    const spawn=async (name, grants, receipt)=>client.actors.spawn({
      harness_spec:{type:'template',name},environment:env,
      mounts:[{virtual_path:'/workspace',host_path:workspace,mode:'read_only'}],grants,
      correlation_id:run,idempotency_key:run,
      metadata:{protocol:'duya.coding/v1',...(receipt?{duya_memory_session:receipt}:{})},
    });
    const session=oracle?await (async()=>{
      const name='duya-oracle-'+run;
      await client.harnesses.register(name,oracleSpec);
      try {
        return {actor:await spawn(name,grants),close:()=>client.harnesses.unregister(name)};
      } catch (error) {
        await client.harnesses.unregister(name);
        throw error;
      }
    })():await createMemoryContractSession({
      registry:plugin.bindings,resource:plugin.resource,environment:env,protectedPaths:[privateDir],spec,
      grants,
      bindings:[{bindingId:'project',scope,scopeId:'canal',store,actions:new Set(actions),
        ...(actions.includes('trace')?{readEvidence:()=>evidence}:{})}],
      register:(name,spec,contractSlots)=>client.harnesses.register(name,spec,{contractSlots}),
      unregister:name=>client.harnesses.unregister(name),kill:id=>client.actors.kill(id),
      spawn,
    });
    const actor=session.actor.actor_id;
    try {
      const { grants }=await client.resources.grants(actor);
      const actual=grants.filter(r=>r.policy==='allow'&&r.resource_pattern===plugin.resource).flatMap(r=>r.actions);
      assert.deepEqual([...new Set(actual)].sort(),(oracle?[]:['bindings',...actions]).sort());
      assert.equal(grants.some(g=>g.policy==='allow'&&g.actions.some(a=>['write','propose','exec'].includes(a))),false);
      const reference=oracle?oracleEvidence.get(task.id):undefined;
      const question=task.ask+' Return only the requested JSON.'+
        (reference?'\n\nReference excerpt (synthetic):\n'+reference:'');
      await client.channels.send({actor_id:actor,priority:'normal',idempotency_key:'question',
        payload:{kind:'user_msg',content:[{type:'text',text:question}]}});
      const entries=await collect(client,actor,Date.now()+120_000);
      const mark=assess(task,oracle?'0':arm,entries,profile);
      const stored=task.marker
        ? approved.some(row=>row.value.includes(task.marker)) : null;
      const returned=task.marker&&!oracle
        ? entries.some(e=>e.kind==='conversation.tool_result'&&e.data?.ok&&
          ['memory_wiki','memory_page','memory_note','memory_trace'].includes(e.data.toolName)&&
          JSON.stringify(e.data.output??null).includes(task.marker)) : null;
      if (fixture && mark.status!=='completed') throw Error('Pilot Actor did not complete: '+JSON.stringify({arm,task:task.id,status:mark.status,...(fixture?{diagnostic:entries.findLast(entry=>entry.kind==='common.system_note')?.data?.detail?.message}:{})}));
      rows.push({arm,task:task.id,repeat:0,elapsed_ms:Math.round(performance.now()-then),...mark,approved_memory_contains_evidence:stored,
        memory_tool_returned_evidence:returned,oracle_evidence_supplied:!!reference});
      checkpoint();
    } finally {
      await client.actors.kill(actor);
      await session.close();
    }
  }
  if (fixture) {
    const aliasSelected=selectedTasks.some(([,task])=>task.id==='alias');
    assert.deepEqual(arms.map(arm=>rows.filter(r=>r.arm===arm&&r.correct).length),
      [selectedTasks.length,selectedTasks.length-Number(aliasSelected),selectedTasks.length,selectedTasks.length]);
    for (const row of rows) {
      assert.equal(row.oracle_evidence_supplied,row.arm==='O'&&row.task!=='control');
      if (row.arm==='O') assert.equal(row.tool_steps,0);
      if (row.task==='alias') {
        assert.equal(row.approved_memory_contains_evidence,false);
        assert.equal(row.memory_tool_returned_evidence,row.arm==='O'?null:row.arm!=='B');
      }
    }
  }

} finally {
  await plugin?.close();
  await host?.dispose();
  store.close();
  if(server) {server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  rmSync(root,{recursive:true,force:true});
}
