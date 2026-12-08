/** An exact transcription of elementary powers, not a general math parser. */
export function transcribeSpokenPowers(text: string, render: (body: string) => string = body => body): string {
  return text.replaceAll(spokenPowerPattern(), (_source, a: string, aPower: string, b?: string, bPower?: string) =>
    render(spokenPower(a, aPower, b, bPower)));
}

export function spokenPowerPattern(): RegExp {
  // Do not mistake the suffix of an English word, tag, path or identifier for a variable.
  return /(?<![A-Za-z0-9_./\\:@#%+~`$-])([A-Za-z])[ \t]*的?[ \t]*(平方|立方)(?:[ \t]*加[ \t]*([A-Za-z])[ \t]*的?[ \t]*(平方|立方))?(?![A-Za-z0-9_./\\:@#%+~`$-])/g;
}

export function spokenPower(a: string, aPower: string, b?: string, bPower?: string): string {
  const exponent = (term: string) => term === "平方" ? "2" : "3";
  return `${a}^${exponent(aPower)}${b && bPower ? ` + ${b}^${exponent(bPower)}` : ""}`;
}
