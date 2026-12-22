import React from "react";
import {
  Archive, ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Box, Check, Circle, CircleCheck, MinusCircle, ChevronDown, ChevronLeft, ChevronRight, ChevronsLeftRight, Copy, Cpu,
  File, FileCode, FileDiff, FileSpreadsheet, FileText, Image, Music2, Video, Zap, ArrowUpRight, Filter, Folder, FolderPlus, GitBranch, GitFork, GitCompareArrows, Laptop, LayoutGrid, List, ListFilter, ListTodo, Maximize2, Menu, Minimize2, MessagesSquare, MoreHorizontal, PanelLeft,
  PanelRight, Paperclip, Pencil, Pin, Plus, RefreshCw, RotateCcw, Search, SearchCode, Server, Settings, Square, createLucideIcon, SunMoon, Terminal, X,
} from "lucide-react";

// The pinned Lucide release does not export SquareDiff yet.
const SquareDiff = createLucideIcon("SquareDiff", [
  ["rect", { x: "3", y: "3", width: "18", height: "18", rx: "2", key: "frame" }],
  ["path", { d: "M9 9h6M12 6v6M9 16h6", key: "plus-minus" }],
]);

const icons = {
  document: File, spreadsheet: FileSpreadsheet, image: Image, audio: Music2, video: Video,
  appearance: SunMoon, bolt: Zap, arrowUpRight: ArrowUpRight, archive: Archive, arrowDown: ArrowDown, arrowRight: ArrowRight, attach: Paperclip, back: ArrowLeft,
  backgroundTasks: ListTodo, branch: GitBranch, fork: GitFork, changes: GitCompareArrows, check: Check, circle: Circle, circleCheck: CircleCheck, circleMinus: MinusCircle, chevron: ChevronRight, chevronDown: ChevronDown, chevronLeft: ChevronLeft, close: X,
  computer: Laptop, coding: ChevronsLeftRight, copy: Copy, file: FileCode, fileDiff: FileDiff, files: FileText, filter: Filter, folder: Folder,
  folderPlus: FolderPlus, forward: ChevronRight, hub: LayoutGrid, inspector: SearchCode, kernel: Server, listFilter: ListFilter, maximize: Maximize2, minimize: Minimize2, models: Cpu,
  menu: Menu, chat: MessagesSquare, more: MoreHorizontal, panel: PanelLeft, panelRight: PanelRight, pencil: Pencil, pin: Pin, rewind: RotateCcw, plugin: Box, plus: Plus, refresh: RefreshCw,
  sessionRail: List, search: Search, send: ArrowUp, settings: Settings, squareDiff: SquareDiff, stop: Square, terminal: Terminal,
};
export type IconName = keyof typeof icons;
export function Icon({ name, size = "md", className }: { name: IconName; size?: "sm" | "md"; className?: string }) {
  const Glyph = icons[name];
  return <Glyph aria-hidden="true" className={["duya-icon", `duya-icon--${size}`, className].filter(Boolean).join(" ")} strokeWidth={1.5} />;
}
