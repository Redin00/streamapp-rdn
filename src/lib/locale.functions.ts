import { createServerFn } from "@tanstack/react-start";
import { getCookie, getRequestHeader } from "@tanstack/react-start/server";

import { LOCALE_STORAGE_KEY, type Locale, detectLocaleFromAcceptLanguage, isLocale } from "./i18n";

export const getInitialLocale = createServerFn({ method: "GET" }).handler(
  async (): Promise<Locale> => {
    const cookieLocale = getCookie(LOCALE_STORAGE_KEY);
    if (isLocale(cookieLocale)) return cookieLocale;
    return detectLocaleFromAcceptLanguage(getRequestHeader("accept-language"));
  },
);
