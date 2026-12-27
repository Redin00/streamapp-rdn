import { createServerFn } from "@tanstack/react-start";
import { getCookie } from "@tanstack/react-start/server";

export type SiteTheme = "cinema" | "anime";

export const THEME_STORAGE_KEY = "streamapp_theme";
export const DEFAULT_SITE_THEME: SiteTheme = "cinema";

export function isSiteTheme(value: unknown): value is SiteTheme {
  return value === "cinema" || value === "anime";
}

export const getInitialTheme = createServerFn({ method: "GET" }).handler(
  async (): Promise<SiteTheme> => {
    const cookieTheme = getCookie(THEME_STORAGE_KEY);
    if (isSiteTheme(cookieTheme)) return cookieTheme;
    return DEFAULT_SITE_THEME;
  },
);
