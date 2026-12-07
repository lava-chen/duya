/** Mark the smallest differing span without changing or interpreting file text. */
export function changedSpan(text: string, other: string) {
  let start = 0, end = 0;
  const limit = Math.min(text.length, other.length);
  while (start < limit && text[start] === other[start]) start++;
  while (end < limit - start && text[text.length - end - 1] === other[other.length - end - 1]) end++;
  return [text.slice(0, start), text.slice(start, text.length - end), text.slice(text.length - end)] as const;
}
