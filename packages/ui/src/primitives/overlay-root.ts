export function overlayRoot(reference: unknown) {
  return reference instanceof Element ? reference.closest<HTMLElement>("[data-theme]") : null;
}
