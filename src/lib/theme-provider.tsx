import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  DEFAULT_SITE_THEME,
  THEME_STORAGE_KEY,
  type SiteTheme,
  isSharedThemeRoutePath,
  isSiteTheme,
  resolveThemeForPath,
} from "./theme.functions";

const COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

function writeThemeCookie(theme: SiteTheme) {
  try {
    if (typeof document !== "undefined") {
      document.cookie = `${THEME_STORAGE_KEY}=${encodeURIComponent(theme)}; path=/; max-age=${COOKIE_MAX_AGE}; SameSite=Lax`;
    }
  } catch {
    // document.cookie unavailable
  }
}

function writeThemeStorage(theme: SiteTheme) {
  writeThemeCookie(theme);
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    }
  } catch {
    // ignore storage errors
  }
}

function applyThemeDom(theme: SiteTheme) {
  if (typeof document === "undefined") return;
  const active = theme === "anime";
  document.documentElement.classList.toggle("anime-theme", active);
  document.body.classList.toggle("anime-ambient-bg", active);
}

interface SiteThemeContextValue {
  theme: SiteTheme;
  isAnimeTheme: boolean;
  setTheme: (next: SiteTheme) => void;
}

const SiteThemeContext = createContext<SiteThemeContextValue>({
  theme: DEFAULT_SITE_THEME,
  isAnimeTheme: false,
  setTheme: () => {},
});

export function useSiteTheme() {
  return useContext(SiteThemeContext);
}

export function ThemeProvider({
  children,
  initialTheme = DEFAULT_SITE_THEME,
  pathname = "/",
}: {
  children: React.ReactNode;
  initialTheme?: SiteTheme;
  pathname?: string;
}) {
  const [savedTheme, setSavedTheme] = useState<SiteTheme>(() =>
    resolveThemeForPath(pathname, initialTheme),
  );

  // Derive the active theme synchronously from the current pathname so Cinema routes
  // (like `/`, `/browse`, `/title/*`, `/watch/*`) can never render with the Anime theme,
  // even for a single frame during hydration or back/forward navigation.
  const theme: SiteTheme = resolveThemeForPath(pathname, savedTheme);

  const hydratedRef = useRef(false);
  const lastSyncedPathRef = useRef<string | null>(null);

  // On initial mount, only hydrate from localStorage on shared routes (e.g. /library, /admin, /login).
  // On dedicated Cinema or Anime routes, the route itself is authoritative and resets stale storage.
  useEffect(() => {
    if (hydratedRef.current) return;
    hydratedRef.current = true;
    const routePath = typeof window !== "undefined" ? window.location.pathname : pathname;
    lastSyncedPathRef.current = routePath;

    if (!isSharedThemeRoutePath(routePath)) {
      const forced = resolveThemeForPath(routePath, initialTheme);
      setSavedTheme(forced);
      writeThemeStorage(forced);
      applyThemeDom(forced);
      return;
    }

    if (initialTheme === "anime") {
      writeThemeStorage("anime");
      return;
    }
    try {
      const stored = localStorage.getItem(THEME_STORAGE_KEY);
      if (isSiteTheme(stored) && stored !== initialTheme) {
        setSavedTheme(stored);
        writeThemeCookie(stored);
      }
    } catch {
      // ignore storage errors
    }
  }, [initialTheme, pathname]);

  // Whenever navigation commits to a dedicated Cinema or Anime route, persist that route's theme
  // so subsequent visits to shared routes (/library, /admin, /login) stay consistent.
  useEffect(() => {
    if (!hydratedRef.current || lastSyncedPathRef.current === pathname) return;
    lastSyncedPathRef.current = pathname;
    if (!isSharedThemeRoutePath(pathname)) {
      const forced = resolveThemeForPath(pathname, DEFAULT_SITE_THEME);
      setSavedTheme(forced);
      writeThemeStorage(forced);
      applyThemeDom(forced);
    }
  }, [pathname]);

  const setTheme = useCallback((next: SiteTheme) => {
    setSavedTheme(next);
    writeThemeStorage(next);
    applyThemeDom(next);
  }, []);

  useEffect(() => {
    applyThemeDom(theme);
  }, [theme]);

  const value = useMemo(
    () => ({
      theme,
      isAnimeTheme: theme === "anime",
      setTheme,
    }),
    [theme, setTheme],
  );

  return <SiteThemeContext.Provider value={value}>{children}</SiteThemeContext.Provider>;
}
