import { z } from "zod";
import { matchesImeEvidence } from "../engine/ime-evidence.js";

const mappingSchema = z.object({ original: z.string().min(2).max(24), replacement: z.string().min(2).max(24),
  evidence: z.array(z.string().max(256)).max(3), blocked: z.boolean() });
const profileSchema = z.array(mappingSchema).max(100);
export type PersonalIme = z.infer<typeof profileSchema>;

export function parsePersonalIme(value: unknown): PersonalIme {
  const parsed = profileSchema.safeParse(value);
  return parsed.success ? parsed.data.filter(item => matchesImeEvidence(item.original, item.replacement)) : [];
}

export function recordImeAcceptance(ime: PersonalIme, original: string, replacement: string, key: string): PersonalIme {
  if (!matchesImeEvidence(original, replacement)) return ime;
  const previous = ime.find(item => item.original === original);
  if (previous?.blocked || previous?.evidence.includes(key) || previous?.evidence.length === 3) return ime;
  const entry = { original, replacement: previous?.replacement ?? replacement,
    evidence: [...(previous?.evidence ?? []), key.slice(0, 256)], blocked: Boolean(previous && previous.replacement !== replacement) };
  return [...ime.filter(item => item.original !== original).slice(-99), entry];
}

export function personalImeRules(ime: PersonalIme): Readonly<Record<string, string>> {
  return Object.fromEntries(ime.filter(item => !item.blocked && new Set(item.evidence).size >= 3).map(item => [item.original, item.replacement]));
}

export function blockImeRule(ime: PersonalIme, original: string): PersonalIme {
  return ime.map(item => item.original === original ? { ...item, blocked: true } : item);
}
