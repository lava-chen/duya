// Bundled marks for the official catalog. No third-party requests and no catalog
// schema change: older clients can continue reading the same published index.
import documents from "./assets/marketplace-logos/documents.svg?inline";
import github from "./assets/marketplace-logos/github.svg?inline";
import pdf from "./assets/marketplace-logos/pdf.svg?inline";
import presentations from "./assets/marketplace-logos/presentations.svg?inline";
import spreadsheets from "./assets/marketplace-logos/spreadsheets.svg?inline";

const officialMarks = new Map([
  ["duya-official.documents", documents],
  ["duya-official.github", github],
  ["duya-official.pdf", pdf],
  ["duya-official.presentations", presentations],
  ["duya-official.spreadsheets", spreadsheets],
]);

export function officialMarketplaceIcon(id: string): string | undefined {
  return officialMarks.get(id);
}
