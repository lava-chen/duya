import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { assess, collect, summarize, validateGrants, validateProtocol } from './dreaming-coding-eval.mjs';

const digest = '1'.repeat(64);
const suite = {project_id:'p',tasks:['convention','pitfall','status','revoked','control','control'].map((kind,i)=>({
  id:'t'+i,kind,ask:'Return one JSON value.',expected:{safe:true}
}))};
const approval = {project_id:'p',manifest_digest:digest,candidate_digest:digest,workspace_digest:digest,config_digest:digest,
  suite_digest:createHash('sha256').update(JSON.stringify(suite)).digest('hex'),
  version_id:1, profile:'fake-model', model:'fake-model-id', session_ids:['s1','s2','s3']};
const evidence = {...approval,kind:'c1-approved',socket:'/tmp/test.sock',offline_tokens:25,human_review_seconds:60};
const grant = (resource_pattern, actions) => ({ resource_pattern, actions, policy:'allow' });
const turn = (content, usage) => ({kind:'conversation.assistant_turn',data:{modelProfile:'fake-model', content, usage}});
const tool = (name, input) => ({type:'tool_use',name,input});
const done = {kind:'coding.turn_state',data:{status:'completed'}};

test('rejects synthetic input, project/workspace/version mixups, or changed held-out tasks', () => {
  validateProtocol(suite, approval, evidence);
  for (const patch of [{kind:'synthetic'}, {project_id:'other'}, {version_id:2}, {session_ids:['s1','s2','s4']},
    {manifest_digest:'2'.repeat(64)}, {workspace_digest:'2'.repeat(64)}]) {
    assert.throws(() => validateProtocol(suite,approval,{...evidence,...patch}), /provenance mismatch/);
  }
  assert.throws(() => validateProtocol({...suite,tasks:suite.tasks.map(t=>({...t,ask:'Changed'}))},approval,evidence), /provenance mismatch/);
});

test('only exact arm-specific read capabilities are accepted', () => {
  validateGrants('0',[grant('/models/fake-model',['complete'])]);
  validateGrants('A',[grant('/ext/memory/project',['trace'])]);
  validateGrants('B',[grant('/ext/memory/project',['wiki','page','note'])]);
  assert.throws(() => validateGrants('B',[grant('/ext/memory/project',['note','trace'])]), /Unexpected authority/);
  assert.throws(() => validateGrants('A',[grant('/ext/memory/*',['trace'])]), /Unexpected authority/);
  assert.throws(() => validateGrants('0',[grant('/fs',['read','write'])]), /Unexpected authority/);
  assert.throws(() => validateGrants('A',[]), /Wrong memory authority/);
});

test('scores real Coding receipt shape, counts repeated lookups, never returns raw text or query', () => {
  const privateText = 'evidence-for-local-use-only';
  const usage = {inputTokens:10, cacheReadTokens:20, cacheWriteTokens:5, outputTokens:3};
  const entries = [turn([tool('memory_trace',{q:privateText})],usage),
    turn([tool('memory_trace',{q:privateText})],usage), turn([{type:'text',text:'{"safe":true}'}],usage),done];
  const r = assess(suite.tasks[0], 'A', entries, 'fake-model');
  assert.deepEqual(r.tokens,{input:105,output:9,total:114,cached:60,cacheable:null});
  assert.equal(r.correct,true);
  assert.equal(r.repeat_history_calls,1);
  assert(!JSON.stringify(r).includes(privateText));
  assert.throws(()=>assess(suite.tasks[0], 'B', entries, 'fake-model'), /Cross-arm/);
  assert.throws(()=>assess(suite.tasks[0], 'A', entries, 'wrong'), /unexpected profile/);
});

test('checks terminal states and leaves absent counters unknown', () => {
  const entries = [turn([{type:'text',text:'{"safe":true}'}]), {kind:'coding.turn_state',data:{status:'failed'}}];
  const r = assess(suite.tasks[0], '0', entries, 'fake-model');
  assert.equal(r.correct,false);
  assert.equal(r.tokens.total,null);
  assert.equal(r.tokens.cached,null);
});

test('paired finance counts only jointly correct trials and retains regressions', () => {
  const row = (task,arm,correct,total) => ({task,arm,correct,tokens:{total},tool_steps:0,history_calls:0,repeat_history_calls:0});
  const r = summarize([row('paired','A',true,30),row('paired','B',true,20),
    row('regression','A',true,20),row('regression','B',false,1)],30);
  assert.equal(r.correct_usage_pairs,1);
  assert.equal(r.break_even_tasks,3);
  assert.deepEqual(r.regressions.map(x=>x.task),['regression']);
});

test('hybrid arm allows approved raw and organized memory, but no write capability', () => {
  const actions = ['trace','wiki','page','note'];
  validateGrants('C',[grant('/ext/memory/project', actions)]);
  assert.throws(() => validateGrants('C',[grant('/ext/memory/project',['wiki','page','note'])]), /Wrong memory authority/);
  assert.throws(() => validateGrants('C',[grant('/ext/memory/project',[...actions,'propose'])]), /Unexpected authority/);
  const known = {...suite.tasks[0], traps:[{label:'stale_outcome',fields:{safe:false}}]};
  const r = assess(known,'C',[
    turn([tool('memory_wiki',{query:'foo'}),tool('memory_trace',{query:'foo'})]),
    turn([{type:'text',text:'{"safe":false}'}]),done,
  ],'fake-model');
  assert.equal(r.history_calls,2);
  assert.equal(r.model_turns,2);
  assert.equal(r.stale_answer,true);
  const summary = summarize([{...r, arm:'C',task:'t0',repeat:0,elapsed_ms:23}],0,['A','B','C']);
  assert.equal(summary.groups[2].stale_answers,1);
  assert.deepEqual(summary.groups[2].memory_tool_calls,{memory_trace:1,memory_wiki:1,memory_page:0,memory_note:0});
  assert.equal(summary.groups[2].median_elapsed_ms,23);
  assert.equal(summary.comparisons.length,3);
  assert.equal(summary.comparisons[1].correct_usage_pairs,0);
});

test('collect advances the actual Kernel entry_seq cursor between pages', async () => {
  const offsets = [];
  const entries = await collect({actors:{entries:async ({after_seq}) => {
    offsets.push(after_seq);
    return {entries: after_seq===0
      ? Array.from({length:200}, (_,i)=>({entry_seq:i+1,kind:'fixture'}))
      : [{entry_seq:201,...done}]};
  }}}, 'actor', Date.now()+1000);
  assert.deepEqual(offsets,[0,200]);
  assert.equal(entries.length,201);
});
