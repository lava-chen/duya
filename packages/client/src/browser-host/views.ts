const sandboxPolicy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:";

export function sandboxedViewProps(title: string, html: string) {
  return {
    title,
    sandbox: "allow-scripts",
    srcDoc: `<!doctype html><meta http-equiv="Content-Security-Policy" content="${sandboxPolicy}">${html}`,
  } as const;
}
