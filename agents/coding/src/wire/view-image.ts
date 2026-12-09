/** Bounded Coding-only image receipt. Neither the Base64 nor the data URI are text output. */
export const VIEW_IMAGE_TOOL = "view_image";
export const MAX_VIEW_IMAGE_BYTES = 512 * 1024;
export const MAX_VIEW_IMAGES_PER_REQUEST = 2;

export type ViewImageMime = "image/png" | "image/jpeg" | "image/webp";
export interface ViewImageReceipt {
  kind: "coding.view_image";
  mimeType: ViewImageMime;
  bytes: number;
  width: number;
  height: number;
  base64: string;
}

export function boundedImageDimensions(width: number, height: number): boolean {
  return Number.isInteger(width) && Number.isInteger(height) &&
    width > 0 && height > 0 && width <= 8192 && height <= 8192 && width * height <= 16_777_216;
}

export function viewImageReceipt(value: unknown): ViewImageReceipt | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const rec = value as Partial<ViewImageReceipt>;
  if (rec.kind !== "coding.view_image" ||
    (rec.mimeType !== "image/png" && rec.mimeType !== "image/jpeg" && rec.mimeType !== "image/webp") ||
    typeof rec.bytes !== "number" || !Number.isSafeInteger(rec.bytes) || rec.bytes < 1 || rec.bytes > MAX_VIEW_IMAGE_BYTES ||
    typeof rec.width !== "number" || typeof rec.height !== "number" || !boundedImageDimensions(rec.width, rec.height) ||
    typeof rec.base64 !== "string" || rec.base64.length !== 4 * Math.ceil(rec.bytes / 3)) return;
  return rec as ViewImageReceipt;
}

export function displayViewImageResult(value: unknown): { mimeType: ViewImageMime; bytes: number; width: number; height: number } | undefined {
  const receipt = viewImageReceipt(value);
  return receipt && { mimeType: receipt.mimeType, bytes: receipt.bytes, width: receipt.width, height: receipt.height };
}
