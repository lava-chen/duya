import type { SessionProjection } from "../../presentation/projection";

export function visibleSessionTitle(title: string | null | undefined, projection: SessionProjection | null): string {
  const provided = title?.trim();
  if (provided) return provided;

  for (const entry of projection?.entries ?? []) {
    if (entry.kind !== "conversation.user_msg") continue;
    const data = entry.data;
    if (!data || typeof data !== "object" || Array.isArray(data) || !Array.isArray(data.content)) continue;
    for (const part of data.content) {
      if (!part || typeof part !== "object" || Array.isArray(part) || part.type !== "text" || typeof part.text !== "string") continue;
      const line = part.text.trim().split(/\r?\n/, 1)[0];
      if (line) return line.length > 96 ? line.slice(0, 95) + "…" : line;
    }
  }

  return "";
}
