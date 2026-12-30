// Disposable active-effect fixture: identical key/args across explicit resume.
// Never reconcile an unknown provider result, never issue a second key.
import assert from 'node:assert/strict';
import {connectHarness} from '../index.mjs';
const h=await connectHarness();
try{
 const boot=await h.bootstrap();
 const m=await h.receive({timeoutMs:4000});assert(m);assert.equal(m.payload.question,'active loss');
 const key=`active-loss-${m.seq}`;
 const invoke=()=>h.invoke('/models/default','complete',{prompt:'active loss'},{idempotencyKey:key,stream:true});
 if(boot.unresolved_effects.some(effect=>effect.idempotency_key===key&&effect.status==='UNKNOWN')){
  await assert.rejects(invoke(),err=>err.code==='EFFECT_UNKNOWN');
  // Terminal fixture result, not a claim that a real remote effect never
  // executed. The provider outcome remains UNKNOWN in the ledger.
  await h.commit({expectedCheckpointSeq:boot.checkpoint?.cp_seq??0,ackedSeqs:[m.seq],terminal:true,events:[{event_type:'fixture.active_loss_unknown',payload:{status:'UNKNOWN',duplicate:false}}]});
 }else{
  await invoke();throw Error('controlled incomplete stream unexpectedly completed');
 }
}finally{await h.close();}
