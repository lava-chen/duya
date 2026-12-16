export const documentLimit = 32;
export const contentLimit = 16_000;
export const fileByteLimit = 48_000;
export const titleLimit = 80;
export const materialPathPattern = /^inputs\/[^/\\\x00-\x1f]{1,80}\.md$/u;

export function materialPath(title: string) {
  const name = title.trim().normalize("NFC");
  if (name.length > titleLimit || !/^[\p{L}\p{N}_-][\p{L}\p{M}\p{N} _().（）-]*$/u.test(name)) return;
  return "inputs/" + name + ".md";
}

export function validMaterialContent(content: unknown): content is string {
  return typeof content === "string" && content.length <= contentLimit && Boolean(content.trim()) &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(content);
}
