// A deliberately small reading table. Unknown or polyphonic characters do not
// qualify for automatic promotion; this is not a general-purpose pinyin parser.
const PINYIN: Readonly<Record<string, string>> = {
  版: "ban", 板: "ban", 初: "chu", 出: "chu", 设: "she", 计: "ji", 季: "ji", 记: "ji",
  转: "zhuan", 专: "zhuan", 也: "ye", 业: "ye", 真: "zhen", 针: "zhen", 长: "", 张: "zhang",
  高: "gao", 告: "gao", 打: "da", 大: "da", 错: "cuo", 措: "cuo", 式: "shi", 试: "shi",
  工: "gong", 公: "gong", 整: "zheng", 正: "zheng", 码: "ma", 马: "ma", 编: "bian", 边: "bian",
};

function fuzzyReading(reading: string): string {
  return reading.replace(/^(?:zh|ch|sh)/, value => value[0]).replace(/^n/, "l").replace(/([iae]n)g$/, "$1");
}

function keyDistance(a: string, b: string): number {
  if (a === b) return 0;
  const rows = ["qwertyuiop", "asdfghjkl", "zxcvbnm"];
  const location = (key: string) => rows.flatMap((row, y) => row.includes(key) ? [[row.indexOf(key) + [0, 0.25, 0.75][y], y]] : [])[0];
  const left = location(a);
  const right = location(b);
  return left && right && Math.hypot(left[0] - right[0], left[1] - right[1]) <= 1.3 ? 0.5 : 1;
}

export function matchesImeEvidence(source: string, replacement: string): boolean {
  if (source === replacement) return false;
  if (/^[a-z]{4,24}$/i.test(source) && /^[a-z]{4,24}$/i.test(replacement)) {
    if (source.length !== replacement.length) return false;
    const distance = [...source.toLowerCase()].reduce((sum, key, i) => sum + keyDistance(key, replacement[i].toLowerCase()), 0);
    return distance > 0 && distance <= 0.5;
  }
  if (!/^\p{Script=Han}{2,8}$/u.test(source) || !/^\p{Script=Han}{2,8}$/u.test(replacement)) return false;
  const left = [...source];
  const right = [...replacement];
  if (left.length !== right.length) return false;
  const changed = left.filter((character, i) => character !== right[i]).length;
  if (changed !== 1) return false;
  return left.every((character, i) => {
    if (character === right[i]) return true;
    const before = PINYIN[character];
    const after = PINYIN[right[i]];
    return Boolean(before && after && fuzzyReading(before) === fuzzyReading(after));
  });
}
