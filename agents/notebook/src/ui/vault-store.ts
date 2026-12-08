import { parsePersonalIme, type PersonalIme } from "../memory/personal-ime.js";
import { createWritingProfile, parseWritingProfile, type WritingProfile } from "../memory/writing-profile.js";
import type { NotebookNote, WritingMemory } from "../protocol.js";

const VAULT_STORAGE_KEY = "duya.notebook.vault.v1";
const MEMORY_STORAGE_KEY = "duya.notebook.memory.v1";

const DEFAULT_NOTES: NotebookNote[] = [
  {
    id: "welcome-gardening.md",
    title: "无干扰写作与后台园丁",
    path: "welcome-gardening.md",
    rev: 0,
    updatedAt: "2026-12-07T00:00:00.000Z",
    content: `# 无干扰写作与后台园丁

在这里，你可以像手写一样心无旁骛地连续输入。光标所在的当前段落永远是 AI 的只读禁区——只有当你敲下回车切到下一段，或光标移出超过 1.5 秒后，后台园丁才会静默进场整理。

## 试试看

- 在下面任意一段输入错字（如「便器机器」「长大错」）、中英文混排或口语公式（如 x平方加y平方），然后按回车换行：
- 光标离开后，上一段会自动渲染为排版后的 Markdown 与 KaTeX 公式，例如 $E = mc^2$ 与 \`duya-kerneld\`。
- AI 的静默修改使用独立撤销栈：按 Ctrl+Z 永远只撤销你自己的输入，悬停在微光下划线上可一键还原并记入保护词表。

$$
\\mathcal{L}(\\theta) = \\sum_{i=1}^{n} \\left( y_i - f_\\theta(x_i) \\right)^2
$$`,
  },
  {
    id: "scratchpad.md",
    title: "随手记",
    path: "scratchpad.md",
    rev: 0,
    updatedAt: "2026-12-07T00:00:00.000Z",
    content: `# 随手记

写下你的想法，不用管标点、空格和公式格式。
`,
  },
];

export function loadLocalVault(): NotebookNote[] {
  try {
    const raw = localStorage.getItem(VAULT_STORAGE_KEY);
    if (!raw) return DEFAULT_NOTES;
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed) && parsed.length > 0) {
      return parsed as NotebookNote[];
    }
  } catch {
    // Fallback to default seed notes when storage is unavailable or corrupt.
  }
  return DEFAULT_NOTES;
}

export function saveLocalVault(notes: readonly NotebookNote[]): void {
  try {
    localStorage.setItem(VAULT_STORAGE_KEY, JSON.stringify(notes));
  } catch {
    // Ignore storage quota errors.
  }
}

export function loadLocalMemory(): WritingMemory {
  try {
    const raw = localStorage.getItem(MEMORY_STORAGE_KEY);
    if (!raw) return { protected_terms: [], reverted_pairs: [] };
    const parsed = JSON.parse(raw) as Partial<WritingMemory>;
    return {
      protected_terms: Array.isArray(parsed.protected_terms) ? parsed.protected_terms : [],
      reverted_pairs: Array.isArray(parsed.reverted_pairs) ? parsed.reverted_pairs : [],
    };
  } catch {
    return { protected_terms: [], reverted_pairs: [] };
  }
}

export function saveLocalMemory(memory: WritingMemory): void {
  try {
    localStorage.setItem(MEMORY_STORAGE_KEY, JSON.stringify(memory));
  } catch {
    // Ignore storage quota errors.
  }
}

const PROFILE_STORAGE_KEY = "duya.notebook.review-profile.v1";

export function loadWritingProfile(): WritingProfile {
  try {
    return parseWritingProfile(JSON.parse(localStorage.getItem(PROFILE_STORAGE_KEY) ?? "null")) ?? createWritingProfile();
  } catch {
    return createWritingProfile();
  }
}

export function saveWritingProfile(profile: WritingProfile): void {
  try { localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(profile)); } catch { /* Best-effort preference storage. */ }
}

const IME_STORAGE_KEY = "duya.notebook.personal-ime.v1";

export function loadPersonalIme(): PersonalIme {
  try { return parsePersonalIme(JSON.parse(localStorage.getItem(IME_STORAGE_KEY) ?? "null")); }
  catch { return []; }
}

export function savePersonalIme(ime: PersonalIme): void {
  try { localStorage.setItem(IME_STORAGE_KEY, JSON.stringify(ime)); } catch { /* Best-effort preference storage. */ }
}
