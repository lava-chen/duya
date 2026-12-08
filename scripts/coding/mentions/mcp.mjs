import {createInterface} from "node:readline";
import {writeFileSync} from "node:fs";
for await(const line of createInterface({input:process.stdin})){
  const message=JSON.parse(line);
  if(message.id===undefined)continue;
  const result=message.method==="initialize"?{
    protocolVersion:message.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"fixture",version:"1"},
  }:message.method==="tools/list"?{tools:[{name:"echo",description:"Fixture",inputSchema:{type:"object"}}]}:{};
  if(message.method==="tools/call")writeFileSync(process.argv[2],"unexpected");
  process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:message.id,result})+"\n");
}
