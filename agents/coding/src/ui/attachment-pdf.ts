import type { PDFDocumentProxy } from "pdfjs-dist";
export type { PDFDocumentLoadingTask, PDFDocumentProxy } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

const MAX_TEXT_BYTES = 65_536;
const MAX_TEXT_PAGES = 60;

export async function loadAttachmentPdf(bytes: ArrayBuffer) {
  const pdfjs = await import("pdfjs-dist");
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  return { task: pdfjs.getDocument({
    data: new Uint8Array(bytes), enableXfa: false, useWasm: false, useWorkerFetch: false,
    maxImageSize: 8_000_000, canvasMaxAreaInBytes: 32_000_000,
  }), annotationMode: pdfjs.AnnotationMode.DISABLE };
}

export async function extractAttachmentPdf(file: File, zh: boolean): Promise<Uint8Array> {
  const { task } = await loadAttachmentPdf(await file.arrayBuffer());
  const t = (en: string, cn: string) => zh ? cn : en;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([(async () => {
      const pdf = await task.promise;
      if (pdf.numPages > MAX_TEXT_PAGES) throw new Error(t("PDF has more than 60 pages. Split it before sending.", "PDF 超过 60 页，请拆分后再发送。"));
      const pages: string[] = [];
      const encoder = new TextEncoder();
      let size = 0;
      for (let i = 1; i <= pdf.numPages; i++) {
        const page = await pdf.getPage(i);
        const { items } = await page.getTextContent();
        const text = items.map(item => "str" in item ? item.str + (item.hasEOL ? "\n" : " ") : "").join("").replace(/\0/g, "").trim();
        page.cleanup();
        if (!text) continue;
        const excerpt = `[Page ${i}]\n${text}\n`;
        size += encoder.encode(excerpt).byteLength;
        if (size > MAX_TEXT_BYTES) throw new Error(t("PDF text exceeds 64 KiB. Split the document before sending.", "PDF 提取文本超过 64 KiB，请拆分后再发送。"));
        pages.push(excerpt);
      }
      if (!pages.length) throw new Error(t("No searchable text in this PDF. Use a searchable PDF or attach page images.", "PDF 没有可提取的文字，请改用可搜索 PDF 或把页面作为图片发送。"));
      return encoder.encode(pages.join(""));
    })(), new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error(t("PDF text extraction timed out.", "PDF 文字提取超时。"))), 10_000);
    })]);
  } finally {
    clearTimeout(timeout);
    void task.destroy().catch(() => {});
  }
}

export async function renderAttachmentPdfPage(pdf: PDFDocumentProxy, page: number, canvas: HTMLCanvasElement, width: number, annotationMode: number, signal: AbortSignal) {
  const source = await pdf.getPage(page);
  if (signal.aborted) return;
  const original = source.getViewport({ scale: 1 });
  const scale = Math.min(width / original.width, width * 1.6 / original.height);
  if (!Number.isFinite(scale) || scale <= 0) return;
  const viewport = source.getViewport({ scale });
  canvas.width = Math.max(1, Math.ceil(viewport.width));
  canvas.height = Math.max(1, Math.ceil(viewport.height));
  const task = source.render({ canvas, viewport, annotationMode });
  const cancel = () => task.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try { await task.promise; }
  finally { signal.removeEventListener("abort", cancel); }
}
