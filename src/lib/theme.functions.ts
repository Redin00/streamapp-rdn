import { createServerFn } from "@tanstack/react-start";
import { getCookie } from "@tanstack/react-start/server";

export type SiteTheme = "cinema" | "anime";

export const THEME_STORAGE_KEY = "streamapp_theme";
export const DEFAULT_SITE_THEME: SiteTheme = "cinema";

export function isSiteTheme(value: unknown): value is SiteTheme {
  return value === "cinema" || value === "anime";
}

export function isAnimeRoutePath(pathname: string): boolean {
  return pathname === "/anime" || pathname.startsWith("/anime/");
}

export function isSharedThemeRoutePath(pathname: string): boolean {
  return (
    pathname === "/library" ||
    pathname.startsWith("/library/") ||
    pathname === "/admin" ||
    pathname.startsWith("/admin/") ||
    pathname === "/login" ||
    pathname === "/register"
  );
}

/**
 * Authoritative theme resolution for any pathname:
 * - `/anime` and `/anime/*` always use `"anime"`.
 * - Shared pages (`/library`, `/admin`, `/login`, `/register`) preserve the saved theme.
 * - Cinema pages (`/`, `/browse`, `/search`, `/title/*`, `/watch/*`, `/person/*`)
 *   always use `"cinema"` so Cinema views can never render with the Anime theme.
 */
export function resolveThemeForPath(pathname: string, savedTheme: SiteTheme): SiteTheme {
  if (isAnimeRoutePath(pathname)) return "anime";
  if (isSharedThemeRoutePath(pathname)) return savedTheme;
  return "cinema";
}

export const getInitialTheme = createServerFn({ method: "GET" }).handler(
  async (): Promise<SiteTheme> => {
    const cookieTheme = getCookie(THEME_STORAGE_KEY);
    if (isSiteTheme(cookieTheme)) return cookieTheme;
    return DEFAULT_SITE_THEME;
  },
);
