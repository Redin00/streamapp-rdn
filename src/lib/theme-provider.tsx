import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";

import {
  DEFAULT_SITE_THEME,
  THEME_STORAGE_KEY,
  type SiteTheme,
  isSiteTheme,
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
}: {
  children: React.ReactNode;
  initialTheme?: SiteTheme;
}) {
  const [theme, setThemeState] = useState<SiteTheme>(initialTheme);

  // Hydrate from localStorage if the cookie wasn't yet present on first visit
  useEffect(() => {
    if (initialTheme === "anime") {
      writeThemeCookie("anime");
      try {
        localStorage.setItem(THEME_STORAGE_KEY, "anime");
      } catch {
        // ignore storage errors
      }
      return;
    }
    try {
      const saved = localStorage.getItem(THEME_STORAGE_KEY);
      if (isSiteTheme(saved) && saved !== theme) {
        setThemeState(saved);
        writeThemeCookie(saved);
      }
    } catch {
      // ignore storage errors
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const setTheme = useCallback((next: SiteTheme) => {
    setThemeState(next);
    writeThemeCookie(next);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // ignore storage errors
    }
    if (typeof document !== "undefined") {
      const active = next === "anime";
      document.documentElement.classList.toggle("anime-theme", active);
      document.body.classList.toggle("anime-ambient-bg", active);
    }
  }, []);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const active = theme === "anime";
    document.documentElement.classList.toggle("anime-theme", active);
    document.body.classList.toggle("anime-ambient-bg", active);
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
