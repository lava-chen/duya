import { compare, digest, observation, refKey, type Draft, type Extracted, type SourceRef, type SyntheticInput, type Window } from "./model.mts";

export interface Extractor {
  readonly version: string;
  extract(window: Readonly<Window>): readonly Draft[];
}

export class DeterministicExtractor implements Extractor {
  readonly version = "synthetic-observation/v1";
  extract(window: Readonly<Window>): Draft[] {
    return window.turns.flatMap(turn => turn.entries.flatMap(entry => entry.observation ? [{
      ...entry.observation, evidence_refs: [{ session_id: window.session_id, entry_id: entry.entry_id }],
    }] : []));
  }
}

export const DEFAULT_WINDOW_BYTES = 32 * 1024;
export const inputRefs = (window: Window): SourceRef[] => window.turns.flatMap(turn =>
  turn.entries.map(entry => ({ session_id: window.session_id, entry_id: entry.entry_id })));

export function splitWindows(input: Pick<SyntheticInput, "sessions">, maxBytes = DEFAULT_WINDOW_BYTES): Window[] {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error("Invalid window byte limit");
  const result: Window[] = [];
  for (const session of [...input.sessions].sort((a, b) => compare(a.session_id, b.session_id))) {
    for (const segment of session.segments) {
      const make = (turns: Window["turns"]): Window => ({ session_id: session.session_id, segment_id: segment.segment_id, turns });
      const fits = (window: Window) => Buffer.byteLength(JSON.stringify(window)) <= maxBytes;
      let turns: Window["turns"] = [];
      for (const turn of segment.turns) {
        if (!fits(make([turn]))) throw new Error(`Complete turn exceeds window limit: ${session.session_id}/${turn.turn_id}`);
        if (turns.length && !fits(make([...turns, turn]))) {
          result.push(make(turns));
          turns = [];
        }
        turns.push(turn);
      }
      if (turns.length) result.push(make(turns));
    }
  }
  return result;
}

export function stripRevoked(window: Window, revoked: ReadonlySet<string>): Window {
  return { ...window, turns: window.turns.map(turn => ({
    ...turn, entries: turn.entries.filter(entry => !revoked.has(refKey({ session_id: window.session_id, entry_id: entry.entry_id }))),
  })).filter(turn => turn.entries.length > 0) };
}

export function runExtractor(extractor: Extractor, window: Window): Extracted[] {
  const input_refs = inputRefs(window);
  const allowed = new Map(input_refs.map(ref => [refKey(ref), ref]));
  const drafts = extractor.extract(structuredClone(window));
  if (drafts.length > 1000) throw new Error("Too many extracted drafts");
  return drafts.map(draft => {
    if (!draft.evidence_refs.length) throw new Error("A draft needs direct evidence");
    const evidence_refs = [...new Set(draft.evidence_refs.map(refKey))].sort(compare).map(key => {
      const ref = allowed.get(key);
      if (!ref) throw new Error("Draft evidence is outside its input window");
      return ref;
    });
    return { ...observation(draft), evidence_refs, input_refs };
  });
}

export const windowDigest = (window: Window): string => digest(window);
