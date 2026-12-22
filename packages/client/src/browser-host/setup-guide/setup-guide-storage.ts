import type { SetupGuideInteractionId } from "./setup-guide-steps";

export const SETUP_GUIDE_STORAGE_KEY = "duya.setupGuide.v1";

const INTERACTION_IDS: readonly SetupGuideInteractionId[] = [
  "used-skill",
  "switched-harness",
];

export interface SetupGuideInteractionRecord {
  readonly firstAt: number;
  readonly count: number;
}

export type SetupGuideInteractionState = Partial<
  Record<SetupGuideInteractionId, SetupGuideInteractionRecord>
>;

export interface SetupGuidePersistedState {
  readonly version: 1;
  readonly sidebarDismissed: boolean;
  readonly interactions: SetupGuideInteractionState;
  readonly seenTours?: readonly string[];
}

export function defaultSetupGuidePersistedState(): SetupGuidePersistedState {
  return {
    version: 1,
    sidebarDismissed: false,
    interactions: {},
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseInteractionRecord(value: unknown): SetupGuideInteractionRecord | undefined {
  if (!isRecord(value)) return undefined;
  const { firstAt, count } = value;
  if (typeof firstAt !== "number" || !Number.isFinite(firstAt) || firstAt < 0) return undefined;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1) return undefined;
  return { firstAt, count };
}

function parseSeenTours(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item === "string" && item.length > 0) {
      seen.add(item);
    }
  }
  return [...seen];
}

export function parseSetupGuideState(raw: unknown): SetupGuidePersistedState {
  if (!isRecord(raw) || raw.version !== 1) return defaultSetupGuidePersistedState();
  const sidebarDismissed = raw.sidebarDismissed === true;
  const interactions: Partial<Record<SetupGuideInteractionId, SetupGuideInteractionRecord>> = {};
  if (isRecord(raw.interactions)) {
    for (const id of INTERACTION_IDS) {
      const parsed = parseInteractionRecord(raw.interactions[id]);
      if (parsed) interactions[id] = parsed;
    }
  }
  const seenTours = parseSeenTours(raw.seenTours);
  // Omit seenTours when empty so legacy callers comparing persisted snapshots stay compatible.
  return seenTours.length > 0
    ? { version: 1, sidebarDismissed, interactions, seenTours }
    : { version: 1, sidebarDismissed, interactions };
}

export function readSetupGuideState(
  storage: Pick<Storage, "getItem"> | undefined = typeof localStorage === "undefined" ? undefined : localStorage,
): SetupGuidePersistedState {
  if (!storage) return defaultSetupGuidePersistedState();
  try {
    const text = storage.getItem(SETUP_GUIDE_STORAGE_KEY);
    if (!text) return defaultSetupGuidePersistedState();
    return parseSetupGuideState(JSON.parse(text) as unknown);
  } catch {
    return defaultSetupGuidePersistedState();
  }
}

export function writeSetupGuideState(
  state: SetupGuidePersistedState,
  storage: Pick<Storage, "setItem"> | undefined = typeof localStorage === "undefined" ? undefined : localStorage,
): void {
  if (!storage) return;
  try {
    storage.setItem(SETUP_GUIDE_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota or restricted-context failures so onboarding never breaks the shell.
  }
}

export function hasSetupGuideInteraction(
  interactions: SetupGuideInteractionState,
  id: SetupGuideInteractionId,
): boolean {
  const record = interactions[id];
  return record !== undefined && record.count >= 1;
}

export function recordSetupGuideInteraction(
  state: SetupGuidePersistedState,
  id: SetupGuideInteractionId,
  now: number = Date.now(),
): SetupGuidePersistedState {
  const existing = state.interactions[id];
  const nextRecord: SetupGuideInteractionRecord = existing
    ? { firstAt: existing.firstAt, count: existing.count + 1 }
    : { firstAt: Math.max(0, Math.floor(now)), count: 1 };
  return {
    ...state,
    interactions: {
      ...state.interactions,
      [id]: nextRecord,
    },
  };
}

export function hasSeenContextualTour(
  state: SetupGuidePersistedState,
  tourId: string,
): boolean {
  return (state.seenTours ?? []).includes(tourId);
}

export function markContextualTourSeen(
  state: SetupGuidePersistedState,
  tourId: string,
): SetupGuidePersistedState {
  if (!tourId) return state;
  const existing = state.seenTours ?? [];
  if (existing.includes(tourId)) return state;
  return {
    ...state,
    seenTours: [...existing, tourId],
  };
}
