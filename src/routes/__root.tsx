import { QueryClient, QueryClientProvider, queryOptions } from "@tanstack/react-query";
import {
  Outlet,
  Link,
  createRootRouteWithContext,
  useRouter,
  useRouterState,
  HeadContent,
  Scripts,
} from "@tanstack/react-router";
import { type ReactNode, useEffect } from "react";

import appCss from "../styles.css?url";
import { DEFAULT_LOCALE } from "../lib/i18n";
import { useTranslation } from "../lib/i18n-hook";
import { LanguageProvider } from "../lib/i18n-provider";
import { getInitialLocale } from "../lib/locale.functions";
import {
  DEFAULT_SITE_THEME,
  type SiteTheme,
  getInitialTheme,
  resolveThemeForPath,
} from "../lib/theme.functions";
import { ThemeProvider, useSiteTheme } from "../lib/theme-provider";

const localeQuery = queryOptions({
  queryKey: ["locale"],
  queryFn: () => getInitialLocale(),
  staleTime: Infinity,
  gcTime: Infinity,
});

const themeQuery = queryOptions({
  queryKey: ["site-theme"],
  queryFn: () => getInitialTheme(),
  staleTime: Infinity,
  gcTime: Infinity,
});

function NotFoundComponent() {
  const { t } = useTranslation();
  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="max-w-md text-center">
        <h1 className="text-7xl font-bold text-foreground">404</h1>
        <h2 className="mt-4 text-xl font-semibold text-foreground">{t("error_notFoundTitle")}</h2>
        <p className="mt-2 text-sm text-muted-foreground">{t("error_notFoundDesc")}</p>
        <div className="mt-6">
          <Link
            to="/"
            className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          >
            {t("error_goHome")}
          </Link>
        </div>
      </div>
    </div>
  );
}

function ErrorComponent({ error, reset }: { error: Error; reset: () => void }) {
  const router = useRouter();
  const { t } = useTranslation();
  const showDiagnostic = !import.meta.env.PROD;
  const diag =
    showDiagnostic && typeof window !== "undefined"
      ? ((window as unknown as { __HERMES_ERROR_DUMP__?: string }).__HERMES_ERROR_DUMP__ ?? "")
      : "";

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="max-w-md text-center">
        <h1 className="text-xl font-semibold tracking-tight text-foreground">
          {t("error_genericTitle")}
        </h1>
        {showDiagnostic ? (
          <pre className="mt-2 text-left text-xs text-destructive bg-muted/50 p-3 rounded mb-3 max-h-48 overflow-auto">
            {diag || error.message}
          </pre>
        ) : null}
        <p className="mt-2 text-sm text-muted-foreground">{t("error_genericDesc")}</p>
        <div className="mt-6 flex flex-wrap justify-center gap-2">
          <button
            onClick={() => {
              router.invalidate();
              reset();
            }}
            className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          >
            {t("error_tryAgain")}
          </button>
          <a
            href="/"
            className="inline-flex items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-accent"
          >
            {t("error_goHome")}
          </a>
        </div>
      </div>
    </div>
  );
}

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  beforeLoad: async ({ context, location }) => {
    const [initialLocale, cookieTheme] = await Promise.all([
      context.queryClient.ensureQueryData(localeQuery).catch(() => DEFAULT_LOCALE),
      context.queryClient.ensureQueryData(themeQuery).catch(() => DEFAULT_SITE_THEME),
    ]);
    const initialTheme: SiteTheme = resolveThemeForPath(location.pathname, cookieTheme);
    if (initialTheme !== cookieTheme) {
      context.queryClient.setQueryData(themeQuery.queryKey, initialTheme);
    }
    return { initialLocale, initialTheme };
  },
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "StreamApp - Rdn" },
      {
        name: "description",
        content: "Films and series with ratings, seasons and episodes, per profile.",
      },
      { property: "og:title", content: "StreamApp - Rdn" },
      {
        property: "og:description",
        content: "Films and series with ratings, seasons and episodes, per profile.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
    links: [
      {
        rel: "stylesheet",
        href: appCss,
      },
      { rel: "preconnect", href: "https://fonts.googleapis.com" },
      {
        rel: "preconnect",
        href: "https://fonts.gstatic.com",
        crossOrigin: "anonymous",
      },
      {
        rel: "stylesheet",
        href: "https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@500;600;700&family=DM+Sans:wght@400;500;600&display=swap",
      },
      { rel: "icon", href: "/favicon.ico", type: "image/x-icon" },
    ],
  }),

  shellComponent: RootShell,
  component: RootComponent,
  notFoundComponent: NotFoundComponent,
  errorComponent: ErrorComponent,
});

function ThemedHtmlShell({
  initialLocale,
  children,
}: {
  initialLocale: typeof DEFAULT_LOCALE;
  children: ReactNode;
}) {
  const { isAnimeTheme } = useSiteTheme();
  return (
    <html lang={initialLocale} className={isAnimeTheme ? "anime-theme" : undefined}>
      <head>
        <HeadContent />
      </head>
      <body className={isAnimeTheme ? "anime-ambient-bg" : undefined}>
        <LanguageProvider initialLocale={initialLocale}>{children}</LanguageProvider>
        <Scripts />
      </body>
    </html>
  );
}

function RootShell({ children }: { children: ReactNode }) {
  const ctx = Route.useRouteContext() as
    { initialLocale?: typeof DEFAULT_LOCALE; initialTheme?: SiteTheme } | undefined;
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const initialLocale = ctx?.initialLocale ?? DEFAULT_LOCALE;
  const initialTheme = ctx?.initialTheme ?? DEFAULT_SITE_THEME;
  return (
    <ThemeProvider initialTheme={initialTheme} pathname={pathname}>
      <ThemedHtmlShell initialLocale={initialLocale}>{children}</ThemedHtmlShell>
    </ThemeProvider>
  );
}

function RootComponent() {
  const { queryClient } = Route.useRouteContext();
  const { theme, isAnimeTheme } = useSiteTheme();

  useEffect(() => {
    queryClient.setQueryData(themeQuery.queryKey, theme);
  }, [queryClient, theme]);

  useEffect(() => {
    if (import.meta.env.PROD) return;
    const diag: string[] = [];
    const capture = (e: unknown) => {
      const msg = e instanceof Error ? (e.stack ?? e.message) : String(e);
      diag.push(msg.slice(0, 2000));
    };
    const onErr = (ev: Event) => capture((ev as ErrorEvent).error);
    const onRej = (ev: PromiseRejectionEvent) => capture(ev.reason);
    window.addEventListener("error", onErr);
    window.addEventListener("unhandledrejection", onRej);
    return () => {
      window.removeEventListener("error", onErr);
      window.removeEventListener("unhandledrejection", onRej);
      if (diag.length) {
        (window as unknown as Record<string, string>)["__HERMES_ERROR_DUMP__"] = diag.join("\n\n");
        setTimeout(() => window.location.reload(), 150);
      }
    };
  }, []);

  return (
    <QueryClientProvider client={queryClient}>
      <div
        className={`min-h-screen text-foreground ${
          isAnimeTheme ? "anime-theme anime-ambient-bg" : "bg-background"
        }`}
      >
        <Outlet />
      </div>
    </QueryClientProvider>
  );
}
