export function overlayRoot(reference: unknown) {
  return reference instanceof Element ? (reference.closest<HTMLElement>("dialog[open]") ?? reference.closest<HTMLElement>("[data-theme]")) : null;
}
