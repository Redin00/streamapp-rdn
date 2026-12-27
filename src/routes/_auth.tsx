import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  createFileRoute,
  Link,
  Outlet,
  redirect,
  useLocation,
  useNavigate,
} from "@tanstack/react-router";
import { ArrowLeft, Sparkles } from "lucide-react";

import { useTranslation } from "@/lib/i18n-hook";
import { useSiteTheme } from "@/lib/theme-provider";

import { AccountMenu } from "@/components/AccountMenu";
import { LanguageSwitcher } from "@/components/LanguageSwitcher";
import { viewerQuery } from "@/lib/auth/queries";

export const Route = createFileRoute("/_auth")({
  beforeLoad: async ({ context }) => {
    const viewer = await context.queryClient.ensureQueryData(viewerQuery).catch(() => null);
    if (!viewer) {
      throw redirect({ to: "/login", replace: true });
    }
    return { viewer };
  },
  component: AuthLayout,
});

const CINEMA_NAV = [
  { to: "/", labelKey: "nav_dashboard", exact: true },
  { to: "/browse", labelKey: "nav_browse", exact: false },
  { to: "/search", labelKey: "nav_search", exact: false },
  { to: "/library", labelKey: "nav_library", exact: false },
] as const;

const ANIME_NAV = [
  { to: "/anime", labelKey: "anime_navHome", exact: true },
  { to: "/anime/browse", labelKey: "anime_navBrowse", exact: false },
  { to: "/anime/schedule", labelKey: "anime_navSchedule", exact: false },
  { to: "/anime/search", labelKey: "anime_navSearch", exact: false },
  { to: "/library", labelKey: "nav_library", exact: false },
] as const;

function AuthLayout() {
  const { viewer } = Route.useRouteContext();
  const { t } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { isAnimeTheme, setTheme } = useSiteTheme();

  const prevPathRef = useRef(location.pathname);

  // Only activate Anime theme when transitioning FROM a non-anime route INTO /anime*,
  // so clicking "← Film & Serie" while still on /anime never snaps back to Anime mode.
  useEffect(() => {
    const prev = prevPathRef.current;
    prevPathRef.current = location.pathname;
    const wasAnime = prev === "/anime" || prev.startsWith("/anime/");
    const isAnime = location.pathname === "/anime" || location.pathname.startsWith("/anime/");
    if (isAnime && !wasAnime && !isAnimeTheme) {
      setTheme("anime");
      queryClient.setQueryData(["site-theme"], "anime");
    }
  }, [location.pathname, isAnimeTheme, setTheme, queryClient]);

  const isAnimeMode = isAnimeTheme;
  const navItems = isAnimeMode ? ANIME_NAV : CINEMA_NAV;

  function handleSwitchToCinema() {
    setTheme("cinema");
    queryClient.setQueryData(["site-theme"], "cinema");
    void navigate({ to: "/" });
  }

  function handleSwitchToAnime() {
    setTheme("anime");
    queryClient.setQueryData(["site-theme"], "anime");
    void navigate({ to: "/anime" });
  }

  return (
    <div
      className={`flex min-h-screen flex-col overflow-x-clip ${
        isAnimeMode ? "anime-theme anime-ambient-bg" : ""
      }`}
    >
      <header
        className={`sticky top-0 z-50 border-b backdrop-blur-md transition-colors ${
          isAnimeMode
            ? "border-primary/25 bg-background/80 shadow-[0_6px_30px_-14px_rgba(244,63,142,0.35)]"
            : "border-border bg-background/85"
        }`}
      >
        <div className="flex w-full items-center justify-between gap-2 px-3 py-3 sm:gap-4 sm:px-4 sm:py-4 md:px-8">
          <div className="flex min-w-0 items-center gap-2 sm:gap-3">
            {isAnimeMode ? (
              <Link to="/anime" className="flex min-w-0 items-center gap-2">
                <span className="size-2.5 shrink-0 rounded-full bg-primary shadow-[0_0_12px_rgba(244,63,142,0.9)]" />
                <span className="truncate font-display text-base font-semibold tracking-tight sm:text-lg">
                  StreamApp
                </span>
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-primary/45 bg-primary/15 px-2 py-0.5 text-[11px] font-bold tracking-wider text-primary">
                  アニメ
                </span>
              </Link>
            ) : (
              <Link to="/" className="flex min-w-0 items-center gap-2">
                <span className="size-2.5 shrink-0 rounded-full bg-primary" />
                <span className="truncate font-display text-base font-semibold tracking-tight sm:text-lg">
                  StreamApp - Rdn
                </span>
              </Link>
            )}

            {isAnimeMode ? (
              <button
                type="button"
                onClick={handleSwitchToCinema}
                className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-border/80 bg-secondary/70 px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:border-accent/50 hover:text-foreground sm:px-3"
              >
                <ArrowLeft className="size-3.5" />
                <span className="hidden xs:inline sm:inline">{t("nav_backToCinema")}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={handleSwitchToAnime}
                className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-pink-500/40 bg-gradient-to-r from-pink-500/15 via-fuchsia-500/15 to-cyan-400/15 px-2.5 py-1 text-xs font-semibold text-pink-300 shadow-[0_0_16px_-6px_rgba(244,63,142,0.7)] transition-all hover:border-pink-400/70 hover:from-pink-500/25 hover:to-cyan-400/25 hover:text-pink-200 sm:px-3"
              >
                <Sparkles className="size-3.5 text-pink-400" />
                <span>{t("nav_anime")}</span>
                <span className="hidden text-[10px] font-bold tracking-wider text-cyan-300 sm:inline">
                  アニメ
                </span>
              </button>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <LanguageSwitcher />
            <AccountMenu viewer={viewer} />
          </div>
        </div>
        <nav className="flex shrink-0 items-center gap-1 overflow-x-auto overflow-y-hidden whitespace-nowrap px-3 pb-1.5 scrollbar-none sm:px-4 md:overflow-visible md:whitespace-normal md:px-8">
          {navItems.map((item) => (
            <Link
              key={item.to}
              to={item.to}
              activeOptions={{ exact: item.exact }}
              className={`flex shrink-0 rounded-md px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground md:whitespace-normal ${
                isAnimeMode ? "hover:bg-primary/10" : ""
              }`}
              activeProps={{
                className: isAnimeMode
                  ? "bg-primary/20 text-foreground font-medium ring-1 ring-primary/40"
                  : "bg-secondary text-foreground",
              }}
            >
              {t(item.labelKey)}
            </Link>
          ))}
          {viewer.role === "admin" ? (
            <Link
              to="/admin"
              className={`flex shrink-0 rounded-md px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground md:whitespace-normal ${
                isAnimeMode ? "hover:bg-primary/10" : ""
              }`}
              activeProps={{
                className: isAnimeMode
                  ? "bg-primary/20 text-foreground font-medium ring-1 ring-primary/40"
                  : "bg-secondary text-foreground",
              }}
            >
              {t("nav_admin")}
            </Link>
          ) : null}
        </nav>
      </header>
      <main className="mx-auto w-full min-w-0 max-w-7xl flex-1 px-4 py-6 md:px-8 md:py-10">
        <Outlet />
      </main>
      <footer
        className={`border-t ${isAnimeMode ? "border-primary/20 bg-background/50" : "border-border"}`}
      >
        <div className="mx-auto max-w-7xl px-4 py-6 text-xs text-muted-foreground md:px-8">
          {isAnimeMode ? t("anime_footerCaption") : t("footer_caption")}
        </div>
      </footer>
    </div>
  );
}
