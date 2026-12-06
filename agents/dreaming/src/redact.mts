const credentials = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  /\bBearer[ \t]+[A-Za-z0-9._~+\/=-]+/gi,
  /\b[A-Z_][A-Z0-9_]*(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY)[A-Z0-9_]*[ \t]*["']?[ \t]*[:=][ \t]*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}\]]+)/gi,
  /\b(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY)[ \t]*["']?[ \t]*[:=][ \t]*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}\]]+)/gi,
  /\b(?:sk-(?:proj-|ant-api\d+-|or-v\d+-)?[A-Za-z0-9_-]{12,}|(?:gh[pousr]_|github_pat_|xox[baprs]-)[A-Za-z0-9_-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{35})\b/g,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
  /:\/\/[^\s/@:]+:[^\s/@]+@/g,
];

export function redactCredentials(text: string) {
  let count = 0;
  for (const pattern of credentials) {
    text = text.replace(pattern, () => {
      count++;
      return "[REDACTED]";
    });
  }
  return { text, count };
}
