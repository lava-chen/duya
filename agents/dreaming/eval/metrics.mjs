import { isDeepStrictEqual } from 'node:util';

export function score(task, answer) {
  const correct = isDeepStrictEqual(task.expected, answer);
  return {correct, outcome: correct ? 'correct' :
    (task.traps ?? []).find(t=>Object.entries(t.fields).every(([k,v])=>isDeepStrictEqual(answer?.[k],v)))?.label ??
    (answer === null ? 'no_final_answer' : 'wrong_or_incomplete')};
}

export const terms = q => [...new Set(q.toLowerCase().match(/[a-z0-9_]{2,}/g) ?? [])];
export function search(records, query) {
  if (typeof query !== 'string' || query.length > 200) throw new Error('Invalid query');
  const words = terms(query);
  return records.map(row => {
    const corpus = terms(`${row.session_id} ${row.entry_id} ${row.text}`);
    return {row, rank: words.filter(w=>corpus.includes(w)).length};
  }).filter(x=>x.rank).sort((a,b)=>b.rank-a.rank ||
    String(b.row.observed_at ?? '').localeCompare(String(a.row.observed_at ?? '')) ||
    (a.row.session_id+'/'+a.row.entry_id).localeCompare(b.row.session_id+'/'+b.row.entry_id))
    .slice(0,4).map(({row})=>({
      session_id:row.session_id, entry_id:row.entry_id, observed_at:row.observed_at, text:row.text
    }));
}

export function tally(requests) {
  const keys = ['input','output','total','cached','cacheable'];
  return Object.fromEntries(keys.map(k=>[k,requests.length && requests.every(r=>Number.isSafeInteger(r.tokens?.[k]))
    ? requests.reduce((s,r)=>s+r.tokens[k],0):null]));
}

export function comparePair(offline, a, b) {
  if (![offline,a,b].every(Number.isFinite)) return null;
  return a > b ? Math.ceil(offline/(a-b)) : null;
}

export function order(r,hybrid=false) {
  const arms=hybrid?['0','A','B','C']:['0','A','B'];
  return arms.map((_,i)=>arms[(i+r)%arms.length]);
}
