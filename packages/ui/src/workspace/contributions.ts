import type { ReactNode } from "react";
import type { IconName } from "../primitives/icon";

/** The workbench owns the tab and the typed context; the contribution owns the content. */
export interface WorkbenchViewTab {
  readonly id: string;
  readonly pageId: string;
  readonly title: string;
  readonly usePageTitle?: boolean;
  readonly params?: Readonly<Record<string, unknown>>;
}

export interface WorkbenchViewContribution<Context> {
  readonly id: string;
  readonly title: string;
  readonly localizeTitle?: (locale: string) => string;
  readonly icon?: IconName;
  readonly priority?: number;
  readonly multiInstance?: boolean;
  render(tab: WorkbenchViewTab, context: Context): ReactNode;
}

export interface WorkbenchRailContribution<Context> {
  readonly id: string;
  readonly label: string;
  readonly localizeLabel?: (locale: string) => string;
  readonly icon?: IconName;
  readonly order?: number;
  readonly pageId?: string;
  readonly badge?: (context: Context) => ReactNode;
  onSelect?(context: Context): Promise<void> | void;
}

type Registration<T> = { readonly reg: T; readonly registrationOrder: number };
type View = Pick<WorkbenchViewContribution<never>, "id" | "priority">;

function compareViews<T extends View>(a: Registration<T>, b: Registration<T>): number {
  return (b.reg.priority ?? 0) - (a.reg.priority ?? 0) || b.registrationOrder - a.registrationOrder;
}

export function resolveWorkbenchView<T extends View>(entries: readonly Registration<T>[], id: string): T | null {
  return entries.filter(({ reg }) => reg.id === id).sort(compareViews)[0]?.reg ?? null;
}

export function listWorkbenchViews<T extends View>(entries: readonly Registration<T>[]): readonly T[] {
  // Preserve the shell's existing low-to-high discovery order, with the strongest declaration winning per ID.
  const byId = new Map<string, T>();
  for (const { reg } of [...entries].sort(compareViews).reverse()) byId.set(reg.id, reg);
  return [...byId.values()];
}

export function listWorkbenchRailActions<T extends { readonly order?: number }>(entries: readonly Registration<T>[]): readonly T[] {
  return [...entries].sort((a, b) => (a.reg.order ?? 100) - (b.reg.order ?? 100) || a.registrationOrder - b.registrationOrder)
    .map(({ reg }) => reg);
}
