/** Paired real-Coding evaluation. The operator owns the C1 bridge and isolated daemon. */
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { comparePair, order, score, tally } from '../agents/dreaming/eval/metrics.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const token = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const kinds = ['convention', 'pitfall', 'status', 'revoked', 'control'];
const memoryTools = ['memory_trace', 'memory_wiki', 'memory_page', 'memory_note'];
const effects = Object.freeze({ '0': [], A: ['trace'], B: ['wiki', 'page', 'note'], C: ['wiki', 'page', 'note', 'trace'] });

export function validateProtocol(suite, approval, evidence) {
  const tasks = suite?.tasks;
  if (!Array.isArray(tasks) || tasks.length < 6 || tasks.length > 10 ||
      new Set(tasks.map(t => t.id)).size !== tasks.length ||
      !kinds.every(k => tasks.some(t => t.kind === k)) ||
      tasks.filter(t => t.kind === 'control').length > 2 ||
      tasks.some(t => !/^[\w.-]{1,80}$/.test(t.id ?? '') || !kinds.includes(t.kind) ||
        typeof t.ask !== 'string' || !t.ask.trim() || t.ask.length > 6000 ||
        (!t.expected || typeof t.expected !== 'object') || ![1, 3].includes(t.repeat ?? 1))) throw Error('Invalid held-out task suite');
  if (!approval || !suite.project_id || evidence?.kind !== 'c1-approved' ||
      approval.project_id !== suite.project_id || evidence.project_id !== suite.project_id ||
      !digest(approval.manifest_digest) || approval.manifest_digest !== evidence.manifest_digest ||
      !digest(approval.candidate_digest) || approval.candidate_digest !== evidence.candidate_digest ||
      !digest(approval.workspace_digest) || approval.workspace_digest !== evidence.workspace_digest ||
      !digest(approval.suite_digest) || approval.suite_digest !== hash(suite) ||
      !digest(approval.config_digest) || approval.config_digest !== evidence.config_digest ||
      !Number.isSafeInteger(approval.version_id) || approval.version_id < 1 ||
      approval.version_id !== evidence.version_id || token(evidence.offline_tokens) === null ||
      !Number.isFinite(evidence.human_review_seconds) || evidence.human_review_seconds < 0 ||
      typeof approval.profile !== 'string' || !approval.profile ||
      typeof approval.model !== 'string' || !approval.model ||
      !isAbsolute(evidence.socket ?? '') ||
      !Array.isArray(approval.session_ids) || !Array.isArray(evidence.session_ids) ||
      approval.session_ids.length < 3 || approval.session_ids.length > 5 ||
      new Set(approval.session_ids).size !== approval.session_ids.length ||
      approval.session_ids.some(x => typeof x !== 'string' || !x) ||
      hash([...approval.session_ids].sort()) !== hash([...evidence.session_ids].sort())) throw Error('C1 authorization or provenance mismatch');
}
export function historyActions(arm) {
  if (!Object.hasOwn(effects, arm)) throw Error('Unknown evaluation arm');
  return [...effects[arm]];
}
export function validateGrants(arm, grants) {
  // A dedicated, read-only evaluation session. All other resources stay out.
  const actions = historyActions(arm);
  const groups = { '/ext/memory/project': actions, '/fs': ['read', 'stat', 'readdir'] };
  const got = new Set();
  for (const g of grants) {
    if (!['allow', 'deny'].includes(g.policy)) throw Error('Implicit or interactive grants are unsupported');
    if (g.policy === 'deny') continue;
    if (typeof g.resource_pattern !== 'string' || !Array.isArray(g.actions)) throw Error('Invalid grant');
    const permitted = Object.hasOwn(groups, g.resource_pattern) ? groups[g.resource_pattern] :
      /^\/models\/[\w.-]+$/.test(g.resource_pattern) ? ['complete'] : [];
    if (g.actions.some(a => !permitted.includes(a))) throw Error('Unexpected authority on evaluation Actor');
    if (g.resource_pattern === '/ext/memory/project') for (const action of g.actions) got.add(action);
  }
  if (got.size !== effects[arm].length || effects[arm].some(a => !got.has(a))) throw Error('Wrong memory authority for arm');
}
function parseAnswer(text) {
  try { return JSON.parse(text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/, '$1')); }
  catch { return null; }
}
export function assess(task, arm, entries, profile) {
  const turns = entries.filter(e => e.kind === 'conversation.assistant_turn').map(e => e.data);
  if (turns.some(t => t.modelProfile !== profile)) throw Error('Actor used an unexpected profile');
  const actions = turns.flatMap(t => (t.content ?? []).filter(c => c.type === 'tool_use')
    .map(c => ({ name: c.name, digest: hash(c.input ?? null) })));
  const history = actions.filter(a => memoryTools.includes(a.name));
  const names = historyActions(arm).map(a => 'memory_' + a);
  if (history.some(a => !names.includes(a.name))) throw Error('Cross-arm memory tool use');
  const terminal = entries.filter(e => e.kind === 'coding.turn_state').at(-1)?.data?.status ?? null;
  const final = turns.at(-1)?.content?.filter(c => c.type === 'text').map(c => c.text).join('') ?? '';
  const answer = terminal === 'completed' ? parseAnswer(final) : null;
  const seen = new Set();
  let repeats = 0;
  for (const a of history) { const key = a.name + a.digest; if (seen.has(key)) repeats++; seen.add(key); }
  const usage = turns.map(t => {
    const u = t.usage;
    const base = token(u?.inputTokens), output = token(u?.outputTokens);
    const cached = token(u?.cacheReadTokens), written = token(u?.cacheWriteTokens);
    const input = base === null ? null : base + (cached ?? 0) + (written ?? 0);
    return {tokens: {input, output, cached, cacheable: null, total: input === null || output === null ? null : input + output}};
  });
  const grade = terminal === 'completed' && answer !== null ? score(task, answer) : {correct:false,outcome:'no_final_answer'};
  return {...grade, stale_answer: ['stale_outcome', 'revoked_claim'].includes(grade.outcome), status: terminal, model_turns: turns.length, tool_steps: actions.length, history_calls: history.length,
    repeat_history_calls: repeats,
    memory_tool_calls:Object.fromEntries(memoryTools.map(name=>[name,history.filter(a=>a.name===name).length])),
    tokens: tally(usage)};
}

export function summarize(rows, offline, arms = ['0', 'A', 'B']) {
  const groups = arms.map(arm => {
    const rs = rows.filter(row => row.arm === arm);
    return { arm, trials:rs.length, correct:rs.filter(r => r.correct).length,
      stale_answers:rs.filter(r => r.stale_answer).length,
      model_turns:rs.reduce((s,r)=>s+(r.model_turns ?? 0),0),
      tool_steps:rs.reduce((s,r)=>s+r.tool_steps,0),
      history_calls:rs.reduce((s,r)=>s+r.history_calls,0),
      memory_tool_calls:Object.fromEntries(memoryTools.map(name=>[name,rs.reduce((s,r)=>s+(r.memory_tool_calls?.[name] ?? 0),0)])),
      repeat_history_calls:rs.reduce((s,r)=>s+r.repeat_history_calls,0),
      median_elapsed_ms:median(rs.map(r=>r.elapsed_ms).filter(Number.isFinite)), tokens:tally(rs) };
  });
  function compare(baseline, candidate) {
    const pairs = rows.filter(row => row.arm === baseline).flatMap(a => {
      const b = rows.find(row => row.arm === candidate && row.task === a.task && row.repeat === a.repeat);
      return b ? [[a,b]] : [];
    });
    const comparable = pairs.filter(([a,b]) => a.correct && b.correct &&
      Number.isFinite(a.tokens.total) && Number.isFinite(b.tokens.total));
    const mean = comparable.length ? comparable.reduce((s,[a,b])=>s+a.tokens.total-b.tokens.total,0)/comparable.length : null;
    return { baseline, candidate, paired_trials:pairs.length, correct_usage_pairs:comparable.length,
      mean_tokens_saved_on_jointly_correct:mean, break_even_tasks:baseline === 'A' ? comparePair(offline,mean,0) : null,
      regressions:pairs.filter(([a,b])=>a.correct&&!b.correct).map(([,b])=>({task:b.task,repeat:b.repeat,outcome:b.outcome,history_calls:b.history_calls})) };
  }
  const primary = compare('A', 'B');
  return { groups, correct_usage_pairs:primary.correct_usage_pairs, break_even_tasks:primary.break_even_tasks,
    regressions:primary.regressions, comparisons:arms.includes('C') ? [primary, compare('A','C'), compare('B','C')] : [primary] };
}

function median(samples) {
  if (!samples.length) return null;
  const sorted = [...samples].sort((a,b)=>a-b), i = Math.floor(sorted.length/2);
  return sorted.length%2 ? sorted[i] : (sorted[i-1]+sorted[i])/2;
}

export async function collect(client, actor, deadline) {
  let cursor = 0;
  const entries = [];
  while (Date.now() < deadline && entries.length < 4000) {
    const page = await client.actors.entries({actor_id: actor, after_seq: cursor, limit: 200});
    for (const e of page.entries) {
      const seq = e.entry_seq ?? e.seq;
      if (!Number.isSafeInteger(seq) || seq <= cursor) throw Error('Non-monotonic journal');
      cursor = seq;
      entries.push(e);
    }
    if (page.entries.length < 200 && entries.some(e => e.kind === 'coding.turn_state' &&
        ['completed', 'failed', 'cancelled'].includes(e.data?.status))) return entries;
    if (page.entries.length < 200) await sleep(100);
  }
  return entries;
}

async function main([suitePath, approvalPath, bridgePath, output, ...flags]) {
  if (!suitePath || !approvalPath || !bridgePath || !output || flags.length > 1 || flags.some(f => f !== '--hybrid')) {
    throw Error('Usage: node coding-eval.mjs SUITE.json APPROVAL.json TRUSTED_C1_BRIDGE.mjs NEW_OUTPUT_DIR [--hybrid]');
  }
  const hybrid = flags.includes('--hybrid');
  const suite = JSON.parse(readFileSync(suitePath, 'utf8'));
  const approval = JSON.parse(readFileSync(approvalPath, 'utf8'));
  // This local module is trusted operator code, not an uploaded untrusted artifact.
  const { open } = await import(pathToFileURL(resolve(bridgePath)).href);
  const bridge = await open({ approval });
  let client;
  try {
    validateProtocol(suite, approval, bridge.evidence);
    const { connectClient } = await import('../sdk/typescript/packages/client-sdk/index.mjs');
    client = await connectClient(bridge.evidence.socket);
    mkdirSync(output, { mode: 0o700 });
    const rows = [], actorIds = new Set();
    for (const [i, challenge] of suite.tasks.entries()) {
      for (let repeat = 0; repeat < (challenge.repeat ?? 1); repeat++) {
        for (const arm of order(i + repeat, hybrid)) {
          const started = performance.now();
          const actor = await bridge.launchActor({ arm, actions: historyActions(arm), profile: approval.profile });
          if (typeof actor !== 'string' || actorIds.has(actor)) throw Error('Each trial needs a fresh Actor');
          actorIds.add(actor);
          try {
            const { actor: info } = await client.actors.get(actor);
            if (info.harness_spec?.type !== 'template' || info.harness_spec?.name !== 'duya-coding' ||
                info.metadata?.protocol !== 'duya.coding/v1' ||
                !info.environment?.workspace?.roots?.length ||
                info.environment.workspace.roots.some(r => r.mode !== 'read_only')) throw Error('Expected real Coding and read-only roots');
            const before = await client.actors.entries({ actor_id: actor, limit: 200 });
            if (before.entries.some(e => /^conversation\./.test(e.kind))) throw Error('Actor already contains a conversation');
            const { grants } = await client.resources.grants(actor);
            validateGrants(arm, grants);
            if (!grants.some(g => g.policy === 'allow' && g.resource_pattern === '/models/' + approval.profile &&
                g.actions.includes('complete')) || grants.some(g => g.policy === 'allow' && g.resource_pattern.startsWith('/models/') &&
                g.resource_pattern !== '/models/' + approval.profile)) throw Error('Expected only the approved model grant');
            await client.channels.send({actor_id:actor,priority:'normal',idempotency_key:'single-eval-turn',
              payload:{kind:'user_msg', content:[{type:'text', text:challenge.ask + '\nReturn only the requested JSON value.'}]}});
            const entries = await collect(client, actor, Date.now() + 120_000);
            // Must verify the observed upstream model, parameters and egress at the trusted model gateway.
            await bridge.verifyRequests({actor, profile:approval.profile, model:approval.model, configDigest:approval.config_digest});
            rows.push({task:challenge.id,arm,repeat,elapsed_ms:Math.round(performance.now()-started),
              ...assess(challenge,arm,entries,approval.profile)});
            const target = join(output, 'coding-results.json'), tmp = target + '.tmp';
            writeFileSync(tmp, JSON.stringify({kind:'duya-coding-c1', suite_digest:approval.suite_digest,
              manifest_digest:approval.manifest_digest, model:approval.model,
              version_id:approval.version_id, offline_tokens:bridge.evidence.offline_tokens,
              human_review_seconds:bridge.evidence.human_review_seconds,
              summary:summarize(rows,bridge.evidence.offline_tokens,order(0, hybrid)), rows}, null, 2)+'\n', {mode:0o600});
            chmodSync(tmp, 0o600);
            renameSync(tmp, target);
          } finally { await bridge.releaseActor(actor); }
        }
      }
    }
  } finally { client?.close(); await bridge.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main(process.argv.slice(2));
}
