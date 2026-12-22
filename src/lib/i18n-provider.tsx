import React, {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  useCallback,
  useMemo,
} from "react";

import {
  type Locale,
  LANGUAGES,
  DEFAULT_LOCALE,
  LOCALE_STORAGE_KEY,
  IT,
  EN,
  detectBrowserLocale,
  isLocale,
} from "./i18n";

const COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

function writeLocaleCookie(locale: Locale) {
  try {
    if (typeof document !== "undefined") {
      document.cookie = `${LOCALE_STORAGE_KEY}=${encodeURIComponent(locale)}; path=/; max-age=${COOKIE_MAX_AGE}; SameSite=Lax`;
    }
  } catch {
    // document.cookie unavailable
  }
}

function readLocaleCookie(): Locale | null {
  try {
    if (typeof document === "undefined") return null;
    const prefix = `${LOCALE_STORAGE_KEY}=`;
    for (const part of document.cookie.split(";")) {
      const trimmed = part.trim();
      if (trimmed.startsWith(prefix)) {
        const value = decodeURIComponent(trimmed.slice(prefix.length));
        return isLocale(value) ? value : null;
      }
    }
  } catch {
    // document.cookie unavailable
  }
  return null;
}

interface LocaleContextValue {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  languages: typeof LANGUAGES;
  t: (key: string) => string;
  ready: boolean;
}

const LocaleContext = createContext<LocaleContextValue>({
  locale: DEFAULT_LOCALE,
  setLocale: () => {},
  languages: LANGUAGES,
  t: (key: string) => key,
  ready: false,
});

export function useLocale() {
  return useContext(LocaleContext);
}

export function useSetLocale() {
  const { setLocale } = useLocale();
  return setLocale;
}

export function useLocaleReady() {
  const { ready } = useLocale();
  return ready;
}

export function LanguageProvider({
  children,
  initialLocale = DEFAULT_LOCALE,
}: {
  children: React.ReactNode;
  initialLocale?: Locale;
}) {
  const [locale, setLocaleState] = useState<Locale>(initialLocale);
  const [ready, setReady] = useState(false);
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    try {
      if (typeof window !== "undefined") {
        const saved = localStorage.getItem(LOCALE_STORAGE_KEY);
        if (isLocale(saved)) {
          setLocaleState(saved);
          writeLocaleCookie(saved);
        } else if (!readLocaleCookie()) {
          setLocaleState(detectBrowserLocale());
        }
      }
    } catch {
      if (!readLocaleCookie()) {
        setLocaleState(detectBrowserLocale());
      }
    }
    setReady(true);
  }, []);

  const setLocale = useCallback((newLocale: Locale) => {
    if (!LANGUAGES.some((l) => l.code === newLocale)) return;
    setLocaleState(newLocale);
    try {
      localStorage.setItem(LOCALE_STORAGE_KEY, newLocale);
    } catch {
      // localStorage unavailable
    }
    writeLocaleCookie(newLocale);
  }, []);

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.lang = locale;
    }
  }, [locale]);

  const t = useCallback(
    (key: string) => {
      const dict = locale === "it" ? IT : EN;
      const keys = key.split(".");
      let value: unknown = dict;
      for (const k of keys) {
        if (value && typeof value === "object" && k in value) {
          value = (value as Record<string, unknown>)[k];
        } else {
          return key;
        }
      }
      return typeof value === "string" ? value : key;
    },
    [locale],
  );

  const contextValue = useMemo(
    () => ({
      locale,
      setLocale,
      languages: LANGUAGES,
      t,
      ready,
    }),
    [locale, setLocale, ready],
  );

  return <LocaleContext.Provider value={contextValue}>{children}</LocaleContext.Provider>;
}
