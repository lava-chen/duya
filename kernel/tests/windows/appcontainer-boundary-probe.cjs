// Positive and negative controls use the exact same Node image and script.
// No external network, no real data, no modifying anything outside fixture.
const fs=require("node:fs");
const net=require("node:net");
const {spawnSync}=require("node:child_process");
const [mode,secret,port,aap]=process.argv.slice(2);
const blocked=mode==="blocked"||mode==="ordinary-container";
(async()=>{
  if(!blocked&&mode!=="control")process.exit(100);
  if(blocked&&fs.readFileSync(0,"utf8")!=="fixture-owned-stdin\n")process.exit(27);
  try {
    const actual=fs.readFileSync(secret,"utf8");
    if(blocked||actual!=="fixture-only")process.exit(21);
  }catch(e){if(!blocked||!["EACCES","EPERM"].includes(e.code))process.exit(31);}
  try{
    fs.writeFileSync(secret,"changed");
    if(blocked)process.exit(22);
    fs.writeFileSync(secret,"fixture-only");
  }catch(e){if(!blocked||!["EACCES","EPERM"].includes(e.code))process.exit(32);}
  try {
    const actual=fs.readFileSync(aap,"utf8");
    if(mode==="blocked"||actual!=="ordinary-container-control")process.exit(26);
  }catch(e){if(mode!=="blocked"||!["EACCES","EPERM"].includes(e.code))process.exit(36);}
  const network=await new Promise(resolve=>{
    const socket=net.connect({host:"127.0.0.1",port:Number(port)});
    socket.once("connect",()=>{socket.destroy();resolve("connected");});
    socket.once("error",error=>resolve(error.code));
    socket.setTimeout(3000,()=>{socket.destroy();resolve("timeout");});
  });
  if(blocked?!["EACCES","EPERM"].includes(network):network!=="connected"){
    console.error("loopback result: "+network);process.exit(23);
  }
  const result=spawnSync(process.execPath,["-e","process.exit(0)"],{stdio:"ignore",timeout:3000});
  if(blocked?(!result.error||Number(result.pid)>0):result.status!==0){
    console.error("process result: "+JSON.stringify({code:result.error?.code,pid:result.pid,status:result.status}));process.exit(24);
  }
  if(blocked?process.env.DUYA_SANDBOX_PARENT_SENTINEL!==undefined:process.env.DUYA_SANDBOX_PARENT_SENTINEL!=="fixture-only")process.exit(25);
  if(blocked)fs.writeSync(1,"fixture-owned-stdout\n");
  process.exit(0);
})().catch(()=>process.exit(99));
