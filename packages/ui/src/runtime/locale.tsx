import React, { createContext, useContext, type ReactNode } from "react";

const UiLocaleContext = createContext("en");

/** The host owns the selected locale; extensions own their message catalogs. */
export function UiLocaleProvider({ locale, children }: { readonly locale: string; readonly children: ReactNode }) {
  return <UiLocaleContext.Provider value={locale}>{children}</UiLocaleContext.Provider>;
}

export function useUiLocale(): string {
  return useContext(UiLocaleContext);
}
