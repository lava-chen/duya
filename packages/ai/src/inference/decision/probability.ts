/** Choice and ordinal distributions are probabilities, not raw scores or logits. */
export function isProbability(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

/** Allow small wire-format rounding errors, but never silently renormalize. */
export function hasUnitMass(values: readonly number[]): boolean {
  return values.length > 0 && values.every(isProbability)
    && Math.abs(values.reduce((sum, value) => sum + value, 0) - 1) <= 0.001;
}
