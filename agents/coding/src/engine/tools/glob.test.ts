import {describe,expect,it} from "vitest";
import {createGlobTool,globWorkspace} from "./glob.js";

const f=(name:string)=>({name,kind:"file"});
const d=(name:string)=>({name,kind:"dir"});
type Entry=ReturnType<typeof f>;
function fixture(dirs:Record<string,Entry[][]|Error>) {
  const calls: {path:string;cursor?:string;key?:string;signal?:AbortSignal}[]=[];
  const kernel={async invoke(resource:string,action:string,args:{path:string;cursor?:string},opts:{idempotencyKey?:string;signal?:AbortSignal}) {
    expect([resource,action]).toEqual(["/fs","readdir"]);
    calls.push({...args,key:opts.idempotencyKey,signal:opts.signal});
    const pages=dirs[args.path];
    if (!(pages instanceof Array)) throw pages ?? new Error("not found");
    const i=Number(args.cursor??0);
    return {output:{entries:pages[i],scan_version:"v1",next_cursor:i+1<pages.length?String(i+1):null}};
  }} as unknown as Parameters<typeof globWorkspace>[0];
  return {kernel,calls};
}

describe("authorized workspace glob",()=>{
  const repo="/workspace";
  it("uses the actor's workspace for relative paths, including .", async () => {
    const {kernel,calls} = fixture({"/repo/": [[]],"/repo": [[d("packages")]], "/repo/packages": [[f("a.ts")]]});
    expect(await globWorkspace(kernel, {path:"./packages/",pattern:"*.ts"}, {defaultRoot:"/repo/"}))
      .toMatchObject({root:"/repo/packages",matches:["/repo/packages/a.ts"],partial:false});
    expect(await globWorkspace(kernel, {path:".",pattern:"*.ts"}, {defaultRoot:"/repo/"}))
      .toMatchObject({root:"/repo",matches:["/repo/packages/a.ts"],partial:false});
    expect(calls.map(call => call.path)).toEqual(["/repo/packages","/repo","/repo/packages"]);
  });

  it("anchors slash paths, includes zero or many globstar levels and prunes unrelated trees",async()=>{
    const {kernel,calls}=fixture({
      [repo]:[[d("src"),d("packages"),f("root.ts")]],
      [repo+"/src"]:[[f("direct.ts"),d("a"),f("README")]],
      [repo+"/src/a"]:[[d("b")]],
      [repo+"/src/a/b"]:[[f("deep.ts")]],
      [repo+"/packages"]:[[d("src"),f("child.ts")]],
      [repo+"/packages/src"]:[[f("other.ts")]],
    });
    const out=await globWorkspace(kernel,{pattern:"./src/**/*.ts"});
    expect(out).toMatchObject({matches:[repo+"/src/direct.ts",repo+"/src/a/b/deep.ts"],partial:false});
    expect(calls.map(c=>c.path)).toEqual([repo,repo+"/src",repo+"/src/a",repo+"/src/a/b"]);
    expect((await globWorkspace(kernel,{pattern:"**/src/*.ts"})).matches).toEqual([repo+"/src/direct.ts",repo+"/packages/src/other.ts"]);
    expect((await globWorkspace(kernel,{pattern:"*.ts"})).matches).toHaveLength(5);
  });
  it("matches a Unicode scalar with ? and treats dots/brackets as literals",async()=>{
    const {kernel}=fixture({[repo]:[[f("😀[id].ts"),f("⚡x.ts"),f("A[id]Xts"),f(".env")]]});
    expect((await globWorkspace(kernel,{pattern:"?[id].ts"})).matches).toEqual([repo+"/😀[id].ts"]);
    expect((await globWorkspace(kernel,{pattern:".env"})).matches).toEqual([repo+"/.env"]);
  });
  it("reads page two with distinct repeatable keys and knows whether there is an extra hit",async()=>{
    const {kernel,calls}=fixture({[repo]:[[f("1.txt")],[f("2.ts"),f("3.ts")]]});
    await expect(globWorkspace(kernel,{pattern:"*.ts",maxResults:2},{idempotencyKey:"turn:glob"})).resolves.toMatchObject({partial:false,matches:[repo+"/2.ts",repo+"/3.ts"]});
    await expect(globWorkspace(kernel,{pattern:"*.ts",maxResults:1},{idempotencyKey:"turn:glob"})).resolves.toMatchObject({partial:true,reasons:["result_limit"]});
    expect(calls[1]?.key).not.toBe(calls[0]?.key);
    expect(calls[1]?.key).toBe(calls[3]?.key);
  });
  it("finds a file deeper than 16 levels and marks inaccessible branches partial",async()=>{
    const deep=Object.fromEntries(Array.from({length:22},(_,i)=>[repo+"/x".repeat(i+1),[[i===21?f("deep.ts"):d("x")]]]));
    const {kernel}=fixture({...deep,[repo]:[[d("node_modules"),d("protected"),d("x"),{name:"link.ts",kind:"other"}]],[repo+"/protected"]:new Error("denied")});
    const out=await globWorkspace(kernel,{pattern:"*.ts"});
    expect(out.matches).toEqual([repo+"/x".repeat(22)+"/deep.ts"]);
    expect(out).toMatchObject({partial:true,reasons:["unreadable"]});
  });
  it("bounds serialized output and never drops the partial indicator",async()=>{
    const {kernel}=fixture({[repo]:[Array.from({length:200},(_,i)=>f("汉".repeat(65)+i+".ts"))]});
    const out=await globWorkspace(kernel,{pattern:"*.ts"});
    expect(out.matches.length).toBeGreaterThan(0);
    expect(out.reasons).toEqual(["output_budget"]);
    expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThanOrEqual(8192);
  });
  it("skips a repeated budget-limited empty scan but does not cache a complete empty result",async()=>{
    let scans = 0;
    const kernel = {async invoke() { scans++; return {output:{entries:[],scan_version:"v1",scan_limited:true}}; }};
    const tool = createGlobTool("/repo");
    const execute = (input: Record<string,unknown>) =>
      tool.execute(input,{kernel, actorId:"actor",controlState:{activeTurnId:"turn"},idempotencyKey:"test"} as never);
    const parallel = await Promise.all([
      execute({path:"src",pattern:"*.ts"}),
      ...Array.from({length:3}, () => execute({path:"/repo/src/",pattern:"./*.ts",mode:"glob",maxResults:200})),
    ]);
    expect(parallel[0]).toMatchObject({output:{matches:[],partial:true}});
    for (const result of parallel.slice(1)) {
      expect(result).toMatchObject({output:{matches:[],partial:true,skippedRepeat:true}});
    }
    expect(scans).toBe(1);

    const complete = fixture({"/complete":[[]]});
    const completeTool = createGlobTool("/complete");
    for(let i=0;i<2;i++) await expect(completeTool.execute({pattern:"*.ts"},
      {kernel:complete.kernel,actorId:"actor",controlState:{activeTurnId:"turn"},idempotencyKey:"test"} as never))
      .resolves.toMatchObject({output:{matches:[],partial:false}});
    expect(complete.calls).toHaveLength(2);
  });
  it("retains collected hits and reports scan exhaustion instead of false absence",async()=>{
    const {kernel,calls}=fixture({[repo]:[[f("first.ts"),...Array.from({length:200},(_,i)=>d("a"+i))],
      ...Array.from({length:3},(_,k)=>Array.from({length:200},(_,i)=>d("b"+k+"-"+i)))],
      ...Object.fromEntries(Array.from({length:200},(_,i)=>[repo+"/a"+i,[[]]])),
      ...Object.fromEntries(Array.from({length:600},(_,i)=>[repo+"/b"+Math.floor(i/200)+"-"+(i%200),[[]]])),
    });
    const out=await globWorkspace(kernel,{pattern:"*.ts"});
    expect(calls.length).toBe(800);
    expect(out).toMatchObject({matches:[repo+"/first.ts"],partial:true,reasons:["scan_budget"]});
  });
  it("rejects fractional limits, traversal, and cancellation without scanning",async()=>{
    const {kernel,calls}=fixture({});
    await expect(globWorkspace(kernel,{pattern:"*.ts",maxResults:2.5})).rejects.toThrow("integer");
    await expect(globWorkspace(kernel,{pattern:"../*.ts"})).rejects.toThrow("relative");
    const ctrl=new AbortController();
    ctrl.abort(new Error("cancelled by user"));
    await expect(globWorkspace(kernel,{pattern:"*.ts"},{signal:ctrl.signal})).rejects.toThrow("cancelled by user");
    expect(calls).toEqual([]);
  });
  it("does not trust a missing or drifting directory stamp on a continuation",async()=>{
    for(const versioned of [true,false]){
      const kernel={async invoke(_r:string,_a:string,args:{cursor?:string;scan_version?:string}) {
        if(!args.cursor) return {output:{entries:[f("a.ts")],next_cursor:"next",...(versioned?{scan_version:"old"}:{})}};
        expect(args.scan_version).toBe(versioned?"old":undefined);
        return {output:{entries:[f("b.ts")],...(versioned ? {scan_version:"new"} : {})}};
      }} as unknown as Parameters<typeof globWorkspace>[0];
      expect(await globWorkspace(kernel,{pattern:"*.ts"})).toMatchObject({
        partial:true,
        reasons:[versioned?"directory_changed":"directory_unverified"],
        matches:versioned?[repo+"/a.ts"]:[repo+"/a.ts",repo+"/b.ts"],
      });
    }
  });

  it("honors cancellation while a directory RPC is in flight",async()=>{
    const ctrl=new AbortController();
    let resolve!: (v:unknown) => void;
    const kernel={invoke(_r:string,_a:string,_args:unknown,opts:{signal?:AbortSignal}) {
      expect(opts.signal).toBe(ctrl.signal);
      return new Promise(r=>{resolve=r;});
    }} as unknown as Parameters<typeof globWorkspace>[0];
    const pending=globWorkspace(kernel,{pattern:"*.ts"},{signal:ctrl.signal});
    ctrl.abort(new Error("cancelled during RPC"));
    resolve({output:{entries:[]}});
    await expect(pending).rejects.toThrow("cancelled during RPC");
  });
  it("ranks late exact filenames ahead of prefix and subsequence hits with bounded top K",async()=>{
    const {kernel,calls}=fixture({[repo]:[
      [f("model-old.ts"),f("m-o-d-e-l-notes"),d("model-directory")],
      [f("MODEL"),f("m_model.ts"),f("random.ts")],
    ],[repo+"/model-directory"]:[[f("notes.md")]]});
    const full=await globWorkspace(kernel,{pattern:" model ",mode:"fuzzy",maxResults:8});
    expect(full).toMatchObject({partial:false,mode:"fuzzy",matches:[
      repo+"/MODEL",repo+"/model-old.ts",repo+"/m_model.ts",repo+"/m-o-d-e-l-notes",repo+"/model-directory/notes.md",
    ]});
    const top=await globWorkspace(kernel,{pattern:"model",mode:"fuzzy",maxResults:1});
    expect(top).toMatchObject({partial:true,reasons:["result_limit"],matches:[repo+"/MODEL"]});
    expect(calls.some(c=>c.cursor==="1")).toBe(true);
    expect((await globWorkspace(kernel,{pattern:"model-dir/not",mode:"fuzzy"})).matches).toEqual([repo+"/model-directory/notes.md"]);
  });
});
