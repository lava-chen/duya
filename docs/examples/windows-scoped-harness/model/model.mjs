import { connectHarness } from "@duya-ai/harness-sdk";
const harness=await connectHarness();
try{
  const boot=await harness.bootstrap();
  let checkpoint=boot.checkpoint?.cp_seq??0;
  const grant=boot.grants.find(g=>g.resource_pattern.startsWith("/models/")&&g.actions.includes("complete"));
  const queued=[];
  while(!harness.abortSignal.aborted){
    const message=queued.shift() ?? await harness.receive({timeoutMs:4000});
    if(message){
      let resultText="No model permission was approved for this session.";
      if(grant){
        const chunks=[];
        const prompt=String(message.payload?.text??message.payload?.prompt??"");
        const result=await harness.invoke(grant.resource_pattern,"complete",{prompt},{idempotencyKey:`scoped-model-${message.seq}`,stream:true,onDelta:delta=>{if(typeof delta?.text==="string")chunks.push(delta.text);}});
        resultText=chunks.join("")||JSON.stringify(result.output);
      }
      const receipt=await harness.commit({expectedCheckpointSeq:checkpoint,ackedSeqs:[message.seq],events:[{event_type:"assistant.message",payload:{text:resultText}}]});
      checkpoint=receipt.cp_seq;
    }
    if(queued.length)continue;
    const parked=await harness.park({expectedCheckpointSeq:checkpoint,reason:"idle"});checkpoint=parked.cp_seq;
    if(parked.parked)break;
    queued.push(...parked.next_messages);
  }
}finally{await harness.close();}
