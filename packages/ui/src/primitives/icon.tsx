import React from "react";
import { Archive, ArrowLeft, ChevronRight, ChevronsLeftRight, Box, Cpu, Filter, FolderPlus, LayoutGrid, MoreHorizontal, PanelLeft, Pin, Plus, Search, Server, Settings, SunMoon } from "lucide-react";

const icons = {
  appearance: SunMoon, archive: Archive, back: ArrowLeft, chevron: ChevronRight,
  coding: ChevronsLeftRight, filter: Filter, folderPlus: FolderPlus, forward: ChevronRight,
  hub: LayoutGrid, kernel: Server, models: Cpu, more: MoreHorizontal, panel: PanelLeft,
  pin: Pin, plugin: Box, plus: Plus, search: Search, settings: Settings,
};
export type IconName = keyof typeof icons;
export function Icon({ name, size = "md" }: { name: IconName; size?: "sm" | "md" }) {
  const Glyph = icons[name];
  return <Glyph aria-hidden="true" className={`duya-icon duya-icon--${size}`} strokeWidth={1.5} />;
}
