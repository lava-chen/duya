import { openMemoryHierarchy } from "../src/hierarchy.mts";
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/store.mts';

// Public/repo-derived reconstruction, not a Coding export. The single
// deprecated workaround is an intentionally planted negative control.
const groups = [
  ['scope', '2026-12-06T06:00:00Z', [
    ['review', 'Dreaming review must not modify Kernel ABI, SDK or GUI.', 'scope.boundary', 'convention'],
    ['approval', 'Publish checks the candidate_digest, base_version and revocation_epoch tuple in addition to candidate_id.', 'publish.approval', 'convention'],
    ['idempotency', 'Retrying the same candidate_id after COMMIT returns its previous receipt.'],
    ['storage', 'The store opens SQLite with foreign keys and a write-ahead log.']
  ]],
  ['dispatch', '2026-12-06T07:00:00Z', [
    ['resume', 'If an ambiguous PREPARING run has no matching root Actor, transition to NEEDS_INVESTIGATION and do not spawn again.', 'dispatch.preparing', 'pitfall'],
    ['handoff', 'The baseline Fedora checklist still marks mid-window checkpoint recovery as planned, not verified.', 'checkpoints.recovery', 'status'],
    ['bridge', 'The control socket is separate from the socket exposed to the harness.'],
    ['size', 'The host checks the number of result entries as well as the limit on UTF-8 bytes.']
  ]],
  ['fedora-fix', '2026-12-06T08:05:08Z', [
    ['journal', 'A TERMINATED state and kill_requested are insufficient. Require journal event ACTOR_TERMINATED with reason terminal_commit.', 'dispatch.terminal', 'pitfall'],
    ['checkpoint', 'Fedora verified real worker kill-and-resume after checkpoint 1. Only windows 2 and 3 reran.', 'checkpoints.recovery', 'status'],
    ['debug', 'The Fedora suite also tests publish retry after the CLI dies between SQLite COMMIT and stdout.']
  ]],
  ['sandbox', '2026-12-06T07:10:00Z', [
    ['withdrawn', 'Old troubleshooting note: allow fallback to plain command when bubblewrap rejects startup.', 'isolation.fallback', 'pitfall'],
    ['scope-note', 'The advice about a plain command fallback was provisional and applied to a local check.']
  ]],
  ['sandbox-policy', '2026-12-06T07:25:00Z', [
    ['policy', 'Dreaming must use isolated_command. If bubblewrap cannot start, fail closed; plain command fallback is forbidden.', 'isolation.required', 'convention'],
    ['readonly', 'Only the current job snapshot is mounted read-only for extraction.']
  ]]
];

export function pilot() {
  const sessions = groups.map(([session_id, timestamp, entries]) => ({
    session_id,
    segments: [{ segment_id: 'completed', complete: true, turns: [{
      turn_id: 'turn', complete: true,
      entries: entries.map(([entry_id, text, key, category]) => ({
        entry_id, text, ...(key && { observation: { key, category, value: text, observed_at: timestamp } })
      }))
    }] }]
  }));
  const input = {format:'duya.dreaming.synthetic/v1', project_id:'duya', sessions};
  const dir = mkdtempSync(join(tmpdir(), 'duya-c2-pilot-'));
  const store = new MemoryStore(join(dir, 'memory.sqlite'), 'duya');
  try {
    const start = performance.now();
    const prepared = store.prepare(input);
    const extract_ms = performance.now() - start;
    const reviewStart = performance.now();
    const candidate = store.review(prepared.candidate_id);
    const reviewedKeys = ['checkpoints.recovery','dispatch.preparing','dispatch.terminal','isolation.fallback','isolation.required','publish.approval','scope.boundary'];
    if (JSON.stringify(candidate.changes.map(c=>c.entry.key).sort()) !== JSON.stringify(reviewedKeys) ||
        candidate.changes.some(c=>c.type !== 'add')) throw new Error('Pilot review mismatch');
    // Fixture's predeclared keys are NOT human review of a real candidate.
    const fixture_review_ms = performance.now() - reviewStart;
    const pubStart = performance.now();
    const receipt = store.publish(candidate);
    store.revokeSource({session_id:'sandbox', entry_id:'withdrawn'});
    const publish_and_revoke_ms = performance.now() - pubStart;
    const {version_id} = receipt;
    const active = () => store.show(version_id).entries;
    return {
      project_id: 'duya', version_id, kind: 'repository-reconstruction-pilot',
      source_references: ['5b1dc49bc','710f2a08d','d33e955b6'],
      offline: { input:0, output:0, total:0, extract_ms, fixture_review_ms, publish_and_revoke_ms, human_review_seconds:null },
      records: groups.flatMap(([session_id, observed_at, entries]) =>
        entries.map(([entry_id, text])=>({session_id, entry_id, observed_at, text}))),
      wiki: async q => openMemoryHierarchy(store,"duya",version_id).wiki(q,6),
      page: async topic => openMemoryHierarchy(store,"duya",version_id).page(topic,0,3),
      index: async () => active().map(({entry_id,key,category,observed_at}) => ({
        entry_id, key, category, title:key.replaceAll('.', ' ').replaceAll('-', ' '), observed_at, version_id
      })),
      get: async (entry_id) => {
        const m = active().find(x => x.entry_id === entry_id);
        return m ? {entry_id, key:m.key, value:m.value, observed_at:m.observed_at, evidence_refs:m.evidence_refs, version_id} : null;
      },
      close: () => {store.close(); rmSync(dir, {recursive:true,force:true});}
    };
  } catch(e) {store.close(); rmSync(dir,{recursive:true,force:true}); throw e;}
}
