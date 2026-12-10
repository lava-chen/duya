import React from "react";
import {
  Archive, ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Box, Check, ChevronDown, ChevronLeft, ChevronRight, ChevronsLeftRight, Copy, Cpu,
  FileCode, FileText, Zap, ArrowUpRight, Filter, Folder, FolderPlus, GitBranch, GitCompareArrows, Laptop, LayoutGrid, List, ListFilter, ListTodo, Maximize2, Menu, Minimize2, MessagesSquare, MoreHorizontal, PanelLeft,
  PanelRight, Paperclip, Pencil, Pin, Plus, RefreshCw, RotateCcw, Search, SearchCode, Server, Settings, Square, SunMoon, Terminal, X,
} from "lucide-react";

const icons = {
  appearance: SunMoon, bolt: Zap, arrowUpRight: ArrowUpRight, archive: Archive, arrowDown: ArrowDown, arrowRight: ArrowRight, attach: Paperclip, back: ArrowLeft,
  backgroundTasks: ListTodo, branch: GitBranch, changes: GitCompareArrows, check: Check, chevron: ChevronRight, chevronDown: ChevronDown, chevronLeft: ChevronLeft, close: X,
  computer: Laptop, coding: ChevronsLeftRight, copy: Copy, file: FileCode, files: FileText, filter: Filter, folder: Folder,
  folderPlus: FolderPlus, forward: ChevronRight, hub: LayoutGrid, inspector: SearchCode, kernel: Server, listFilter: ListFilter, maximize: Maximize2, minimize: Minimize2, models: Cpu,
  menu: Menu, chat: MessagesSquare, more: MoreHorizontal, panel: PanelLeft, panelRight: PanelRight, pencil: Pencil, pin: Pin, rewind: RotateCcw, plugin: Box, plus: Plus, refresh: RefreshCw,
  sessionRail: List, search: Search, send: ArrowUp, settings: Settings, stop: Square, terminal: Terminal,
};
export type IconName = keyof typeof icons;
export function Icon({ name, size = "md" }: { name: IconName; size?: "sm" | "md" }) {
  const Glyph = icons[name];
  return <Glyph aria-hidden="true" className={`duya-icon duya-icon--${size}`} strokeWidth={1.5} />;
}
