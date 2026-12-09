/** Read display fields without interpreting YAML objects, aliases, or tags. */
export function splitSkillDocument(raw: string): { body: string; description?: string; name?: string; author?: string } {
  const head = /^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/u.exec(raw);
  if (!head || head[0].length > 32_768) return { body: raw };
  const lines = head[1]!.split(/\r?\n/u);
  const read = (field: string) => {
    const start = lines.findIndex(line => line.startsWith(field + ":"));
    if (start < 0) return;
    const scalar = lines[start]!.slice(field.length + 1).trim();
    if (/^[>|](?:[+-]|\d){0,2}$/u.test(scalar)) {
      const block: string[] = [];
      for (const line of lines.slice(start + 1)) {
        if (line && !/^\s/u.test(line)) break;
        block.push(line.trim());
      }
      return block.join(scalar.startsWith(">") ? " " : "\n").trim() || undefined;
    }
    return scalar.replace(/^(["'])(.*)\1$/u, "$2").trim() || undefined;
  };
  return { name: read("name"), description: read("description"), author: read("author"), body: raw.slice(head[0].length).replace(/^\r?\n/u, "") };
}
