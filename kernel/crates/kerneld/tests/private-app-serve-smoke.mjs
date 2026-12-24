// Opt-in Linux only, run against an actually built --features linux-app-admission daemon.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';

const hash = (x) => createHash('sha256').update(x).digest('hex');
const dir = mkdtempSync(join(tmpdir(), 'duya-fd3-test-'));
const plugin = 'duya.test-fixture';
const managed = join(dir, 'plugins', 'local-harness-' + hash(plugin));
mkdirSync(managed, { recursive: true, mode: 0o700 });
const fixture = `
const net = require('node:net');
const readline = require('node:readline');
const sock = net.createConnection(process.env.DUYA_KERNEL_SOCKET);
const lines = readline.createInterface({input:sock})[Symbol.asyncIterator]();
let epoch = null;
async function call(op,payload) {
  sock.write(JSON.stringify({frame:'call',id:op,op,epoch,payload})+'\\n');
  while (true) {
    const line = await lines.next();
    if (line.done) throw Error('closed');
    const reply = JSON.parse(line.value);
    if (reply.id !== op || reply.frame !== 'reply') continue;
    if (!reply.ok) throw Error('bad reply');
    return reply.result;
  }
}
(async()=>{
  const hello = await call('hello',{protocol_version:'1',actor_id:process.env.DUYA_ACTOR_ID,
    lease_token:process.env.DUYA_LEASE_TOKEN});
  epoch=hello.epoch;
  const received=await call('receive',{timeout_ms:6000});
  const message=received.message;
  if (message?.payload?.protocol!=='duya.app/v1' || message?.payload?.command!=='fixture.echo') process.exit(5);
  const entry='fixture_app_event';
  await call('commit',{expected_checkpoint_seq:0,head_entry_id:entry,
    append_entries:[{entry_id:entry,parent_id:null,kind:'app.event',data:{name:'fixture.echoed',data:message.payload.data}}],
    acked_seqs:[message.seq]});
  setInterval(()=>{},1000);
})().catch(()=>process.exit(6));
`;
writeFileSync(join(managed, 'index.mjs'), fixture);
const child = spawn(resolve(process.argv[2]), [
    'serve', '--data-dir', dir, '--internal-app-control',
], { env: { PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'ignore', 'pipe', 'pipe'] });
let logs = '';
child.stderr.on('data', b => { logs = (logs + b).slice(-8192); });
const exited = once(child, 'exit');
const stopTimer = setTimeout(() => child.kill('SIGKILL'), 12_000);
const pipe = child.stdio[3];
const replies = createInterface({ input: pipe })[Symbol.asyncIterator]();
let db;
const waitFor = async (check) => {
    for (let i=0; i<200; ++i) {
        if (check()) return;
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('condition timed out');
};
function directChildren(pid) {
    return readdirSync(`/proc/${pid}/task`).flatMap(t =>
        readFileSync(`/proc/${pid}/task/${t}/children`, 'utf8').trim().split(/\s+/).filter(Boolean)
    );
}
try {
    const first = await replies.next();
    assert.equal(first.done, false, logs);
    const greeting = JSON.parse(first.value);
    assert.equal(greeting.v, 1);
    const epoch = greeting.epoch;
    let sequence = 0;
    const request = async (params) => {
        const id = `p${++sequence}`;
        pipe.write(JSON.stringify({v:1, id, epoch, ...params}) + '\n');
        const reply = await replies.next();
        assert.equal(reply.done, false, logs);
        const result = JSON.parse(reply.value);
        assert.equal(result.id, id);
        return result;
    };
    const approval = {
        op:'admit', pluginId:plugin, version:'1.0.0', generation:'fixture-generation',
        artifactIntegrity:'sha256-'+hash('test-approved source tree'),
        htmlSha256:hash('<p>fixture</p>'), entrySha256:hash(fixture), entry:'index.mjs',
    };
    const invalid = await request({...approval,entrySha256:hash('not approved')});
    assert.equal(invalid.ok,false);
    const opened = await request(approval);
    assert.equal(opened.ok, true, logs);
    const actorId = opened.actorId;
    db = new DatabaseSync(join(dir, 'kernel.db'), {readOnly:true});
    const get = () => db.prepare('select status,lease_epoch from actors where actor_id=?').get(actorId);
    await waitFor(() => get()?.status === 'ACTIVE');
    const epochBefore = get().lease_epoch;
    const owners = directChildren(child.pid);
    assert.ok(owners.length > 0);
    assert.equal((await request({op:'authorize',actorId})).ok,true);
    assert.equal((await request({op:'send',actorId:'act_someone_else',command:'fixture.echo',data:{}})).ok,false);
    assert.equal((await request({op:'poll',actorId:'act_someone_else',after:null})).ok,false);
    assert.equal((await request({op:'send',actorId,command:'fixture.echo',data:{value:'through-private-fd'}})).ok,true);
    let page;
    for (let i=0;i<100;i++) {
        page=await request({op:'poll',actorId,after:null});
        if (page?.events?.length) break;
        await new Promise(resolve=>setTimeout(resolve,20));
    }
    assert.deepEqual(page?.events,[{name:'fixture.echoed',data:{value:'through-private-fd'}}]);
    assert.deepEqual((await request({op:'poll',actorId,after:page.next})).events,[]);

    assert.equal((await request({op:'revoke',actorId})).ok,true);
    await waitFor(() => owners.every(pid => !directChildren(child.pid).includes(pid)));
    assert.equal(get().status,'TERMINATED');
    assert.equal(get().lease_epoch,epochBefore);
    assert.equal((await request({op:'authorize',actorId})).ok,false);
    assert.equal((await request(approval)).ok,false);
    console.log('private FD3 admission, actual bwrap Actor send/poll, revocation and child reap verified');
} finally {
    if (db) db.close();
    clearTimeout(stopTimer);
    child.kill('SIGTERM');
    await exited;
    rmSync(dir,{recursive:true,force:true});
}
