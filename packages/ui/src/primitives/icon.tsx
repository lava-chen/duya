import React from "react";
import {
  Archive, ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Box, ChevronDown, ChevronRight, ChevronsLeftRight, Cpu, FileCode,
  FileText, Filter, Folder, FolderPlus, GitBranch, GitCompareArrows, LayoutGrid, MoreHorizontal, PanelLeft, PanelRight,
  Paperclip, Pin, Plus, RefreshCw, Search, SearchCode, Server, Settings, Square, SunMoon, Terminal,
} from "lucide-react";

const icons = {
  appearance: SunMoon, archive: Archive, arrowDown: ArrowDown, arrowRight: ArrowRight, attach: Paperclip, back: ArrowLeft,
  branch: GitBranch, changes: GitCompareArrows, chevron: ChevronRight, chevronDown: ChevronDown, coding: ChevronsLeftRight,
  file: FileCode, files: FileText, filter: Filter, folder: Folder, folderPlus: FolderPlus, forward: ChevronRight,
  hub: LayoutGrid, inspector: SearchCode, kernel: Server, models: Cpu, more: MoreHorizontal, panel: PanelLeft,
  panelRight: PanelRight, pin: Pin, plugin: Box, plus: Plus, refresh: RefreshCw, search: Search, send: ArrowUp,
  settings: Settings, stop: Square, terminal: Terminal,
};
export type IconName = keyof typeof icons;
export function Icon({ name, size = "md" }: { name: IconName; size?: "sm" | "md" }) {
  const Glyph = icons[name];
  return <Glyph aria-hidden="true" className={`duya-icon duya-icon--${size}`} strokeWidth={1.5} />;
}
