import { createFileRoute, useRouterState } from "@tanstack/react-router";
import { queryOptions, useSuspenseQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Loader2, RotateCcw, Shuffle } from "lucide-react";
import { z } from "zod";

import { TitleCard } from "@/components/TitleCard";
import { ScrollableRow } from "@/components/ScrollableRow";
import { Button } from "@/components/ui/button";
import { getCatalogue } from "@/lib/streaming.functions";
import type { CatalogueDecade, CatalogueSort, CatalogueType } from "@/lib/streaming/types";
import { useTranslation } from "@/lib/i18n-hook";

const browseSearchSchema = z.object({
  page: z.coerce.number().int().min(1).max(500).optional().catch(1),
  type: z.enum(["all", "movie", "tv"]).optional().catch("all"),
  genre: z.string().max(60).optional().catch("all"),
  sort: z.enum(["popularity", "rating", "newest"]).optional().catch("popularity"),
  decade: z.enum(["all", "2020s", "2010s", "2000s", "1990s", "classic"]).optional().catch("all"),
  minScore: z.coerce.number().min(0).max(9).optional().catch(0),
  itaOnly: z
    .union([z.boolean(), z.string()])
    .transform((v) => (v === true || v === "true" || v === "1" ? true : undefined))
    .optional()
    .catch(undefined),
});

interface BrowseParams {
  page: number;
  type: CatalogueType;
  genre: string;
  sort: CatalogueSort;
  decade: CatalogueDecade;
  minScore: number;
  itaOnly: boolean;
}

const catalogueQuery = (params: BrowseParams, lang: "it" | "en") =>
  queryOptions({
    queryKey: [
      "catalogue",
      lang,
      params.type,
      params.sort,
      params.genre,
      params.decade,
      params.minScore,
      params.itaOnly,
      params.page,
    ],
    queryFn: () =>
      getCatalogue({
        data: {
          page: params.page,
          type: params.type,
          sort: params.sort,
          lang,
          ...(params.genre !== "all" ? { genre: params.genre } : {}),
          ...(params.decade !== "all" ? { decade: params.decade } : {}),
          ...(params.minScore > 0 ? { minScore: params.minScore } : {}),
          ...(params.itaOnly ? { itaOnly: true } : {}),
        },
      }),
  });

export const Route = createFileRoute("/_auth/browse")({
  validateSearch: (search: Record<string, unknown>) => browseSearchSchema.parse(search),
  loaderDeps: ({ search }): BrowseParams => ({
    page: search.page ?? 1,
    type: search.type ?? "all",
    genre: search.genre?.trim() || "all",
    sort: search.sort ?? "popularity",
    decade: search.decade ?? "all",
    minScore: search.minScore ?? 0,
    itaOnly: Boolean(search.itaOnly),
  }),
  head: () => ({
    meta: [
      { title: "Browse Catalogue — StreamApp - Rdn" },
      {
        name: "description",
        content:
          "Filter the whole catalogue by films, series and genre with posters, ratings and release years.",
      },
      { property: "og:title", content: "Browse Catalogue — StreamApp - Rdn" },
      {
        property: "og:description",
        content: "Filter every film and series in the catalogue by type and genre.",
      },
    ],
  }),
  loader: ({ context, deps }) => {
    const lang = (context as { initialLocale?: "it" | "en" }).initialLocale ?? "it";
    return context.queryClient.ensureQueryData(catalogueQuery(deps, lang));
  },
  component: Browse,
});

function buildSearch(next: Partial<BrowseParams>, current: BrowseParams) {
  const merged: BrowseParams = {
    page: next.page ?? current.page,
    type: next.type ?? current.type,
    genre: next.genre ?? current.genre,
    sort: next.sort ?? current.sort,
    decade: next.decade ?? current.decade,
    minScore: next.minScore ?? current.minScore,
    itaOnly: next.itaOnly ?? current.itaOnly,
  };
  return {
    ...(merged.page > 1 ? { page: merged.page } : {}),
    ...(merged.type !== "all" ? { type: merged.type } : {}),
    ...(merged.genre !== "all" ? { genre: merged.genre } : {}),
    ...(merged.sort !== "popularity" ? { sort: merged.sort } : {}),
    ...(merged.decade !== "all" ? { decade: merged.decade } : {}),
    ...(merged.minScore > 0 ? { minScore: merged.minScore } : {}),
    ...(merged.itaOnly ? { itaOnly: true as const } : {}),
  };
}

type PaginationToken = number | "ellipsis-left" | "ellipsis-right";

function getPaginationTokens(current: number, total: number): PaginationToken[] {
  if (total <= 7) {
    return Array.from({ length: total }, (_, i) => i + 1);
  }
  const tokens: PaginationToken[] = [1];
  const windowStart = Math.max(2, current - 1);
  const windowEnd = Math.min(total - 1, current + 1);

  if (windowStart > 2) {
    tokens.push("ellipsis-left");
  }
  for (let p = windowStart; p <= windowEnd; p += 1) {
    tokens.push(p);
  }
  if (windowEnd < total - 1) {
    tokens.push("ellipsis-right");
  }
  tokens.push(total);
  return tokens;
}

function Browse() {
  const { t, locale } = useTranslation();
  const navigate = Route.useNavigate();
  const search = Route.useSearch();
  const isTransitioning = useRouterState({ select: (s) => s.status === "pending" });

  const params: BrowseParams = {
    page: search.page ?? 1,
    type: search.type ?? "all",
    genre: search.genre?.trim() || "all",
    sort: search.sort ?? "popularity",
    decade: search.decade ?? "all",
    minScore: search.minScore ?? 0,
    itaOnly: Boolean(search.itaOnly),
  };

  const { data } = useSuspenseQuery(catalogueQuery(params, locale));
  const genres = ["all", ...data.genres];
  const hasGenres = genres.length > 1;
  const totalPages = data.totalPages;
  const numberFmt = locale === "it" ? "it-IT" : "en-US";
  const totalCount = data.totalResults > 0 ? data.totalResults : data.items.length;
  const countLabel = totalCount.toLocaleString(numberFmt);

  const hasActiveFilters =
    params.type !== "all" ||
    params.genre !== "all" ||
    params.sort !== "popularity" ||
    params.decade !== "all" ||
    params.minScore > 0 ||
    params.itaOnly;

  function goTo(next: Partial<BrowseParams>, scrollTop = false) {
    void navigate({
      search: buildSearch(next, params),
    });
    if (scrollTop && typeof window !== "undefined") {
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  }

  function handleTypeChange(nextType: CatalogueType) {
    if (nextType === params.type) return;
    const keepGenre = nextType === "all" ? params.genre : "all";
    goTo({ type: nextType, genre: keepGenre, page: 1 });
  }

  function handleGenreChange(nextGenre: string) {
    if (nextGenre === params.genre) return;
    goTo({ genre: nextGenre, page: 1 });
  }

  function handleSortChange(nextSort: CatalogueSort) {
    if (nextSort === params.sort) return;
    goTo({ sort: nextSort, page: 1 });
  }

  function handleDecadeChange(nextDecade: CatalogueDecade) {
    if (nextDecade === params.decade) return;
    goTo({ decade: nextDecade, page: 1 });
  }

  function handleMinScoreChange(nextScore: number) {
    if (nextScore === params.minScore) return;
    goTo({ minScore: nextScore, page: 1 });
  }

  function handleSurpriseMe() {
    if (data.items.length === 0) return;
    const pick = data.items[Math.floor(Math.random() * data.items.length)];
    if (!pick) return;
    void navigate({
      to: "/title/$id",
      params: { id: pick.slug },
      search: { from: "/browse" },
    });
  }

  function handleReset() {
    void navigate({ search: {} });
  }

  const paginationTokens = totalPages > 1 ? getPaginationTokens(params.page, totalPages) : [];

  return (
    <div className="min-w-0 space-y-6">
      <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <h1 className="font-display text-3xl font-semibold text-foreground">
            {t("browse_title")}
          </h1>
          <p className="mt-1 flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground">
            <span>
              {t(totalCount === 1 ? "browse_titleCount" : "browse_titlesCount", {
                count: countLabel,
              })}
            </span>
            {totalPages > 1 ? (
              <>
                <span aria-hidden="true">·</span>
                <span>
                  {t("browse_pageOf", {
                    page: params.page.toLocaleString(numberFmt),
                    total: totalPages.toLocaleString(numberFmt),
                  })}
                </span>
              </>
            ) : null}
            {isTransitioning ? <Loader2 className="ml-1 size-3.5 animate-spin" /> : null}
          </p>
        </div>

        <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center">
          <select
            value={params.decade}
            onChange={(e) => handleDecadeChange(e.target.value as CatalogueDecade)}
            aria-label={t("browse_decade")}
            className="h-9 w-full rounded-md border border-input bg-card px-2.5 text-xs font-medium text-foreground outline-none transition-colors focus:border-primary sm:w-auto"
          >
            <option value="all">{t("browse_decadeAll")}</option>
            <option value="2020s">2020s</option>
            <option value="2010s">2010s</option>
            <option value="2000s">2000s</option>
            <option value="1990s">1990s</option>
            <option value="classic">{t("browse_decadeClassic")}</option>
          </select>

          <select
            value={params.minScore}
            onChange={(e) => handleMinScoreChange(Number(e.target.value))}
            aria-label={t("browse_minScore")}
            className="h-9 w-full rounded-md border border-input bg-card px-2.5 text-xs font-medium text-foreground outline-none transition-colors focus:border-primary sm:w-auto"
          >
            <option value={0}>{t("browse_minScoreAll")}</option>
            <option value={7}>★ 7.0+</option>
            <option value={8}>★ 8.0+</option>
          </select>

          <select
            value={params.sort}
            onChange={(e) => handleSortChange(e.target.value as CatalogueSort)}
            aria-label={t("browse_orderBy")}
            className="h-9 w-full rounded-md border border-input bg-card px-2.5 text-xs font-medium text-foreground outline-none transition-colors focus:border-primary sm:w-auto"
          >
            <option value="popularity">{t("browse_sortPopularity")}</option>
            <option value="rating">{t("browse_sortRating")}</option>
            <option value="newest">{t("browse_sortNewest")}</option>
          </select>

          <button
            type="button"
            onClick={() => goTo({ itaOnly: !params.itaOnly, page: 1 })}
            aria-pressed={params.itaOnly}
            className={`h-9 w-full rounded-md border px-3 text-xs font-semibold transition-colors sm:w-auto ${
              params.itaOnly
                ? "border-emerald-400/60 bg-emerald-500/15 text-emerald-300"
                : "border-input bg-card text-muted-foreground hover:border-primary/50 hover:text-foreground"
            }`}
          >
            {t("browse_itaOnly")}
          </button>

          {data.items.length > 0 ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleSurpriseMe}
              className={`h-9 w-full gap-1.5 text-xs sm:w-auto ${hasActiveFilters ? "" : "col-span-2 sm:col-span-1"}`}
            >
              <Shuffle className="size-3.5 text-primary" />
              {t("browse_surpriseMe")}
            </Button>
          ) : null}

          {hasActiveFilters ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={handleReset}
              className={`h-9 w-full gap-1.5 text-xs text-muted-foreground hover:text-foreground sm:w-auto ${data.items.length > 0 ? "" : "col-span-2 sm:col-span-1"}`}
            >
              <RotateCcw className="size-3.5" />
              {t("browse_resetFilters")}
            </Button>
          ) : null}
        </div>
      </div>

      <ScrollableRow>
        {(["all", "movie", "tv"] as CatalogueType[]).map((f) => (
          <button
            key={f}
            type="button"
            onClick={() => handleTypeChange(f)}
            className={`shrink-0 rounded-full border px-4 py-1.5 text-xs font-medium transition-colors ${
              params.type === f
                ? "border-primary bg-primary text-primary-foreground"
                : "border-border text-muted-foreground hover:border-primary/50"
            }`}
          >
            {f === "all"
              ? t("browse_all")
              : f === "movie"
                ? t("dashboard_films")
                : t("dashboard_series")}
          </button>
        ))}
        {hasGenres ? (
          <>
            <span className="mx-1 h-5 w-px shrink-0 bg-border" />
            {genres.map((g) => (
              <button
                key={g}
                type="button"
                onClick={() => handleGenreChange(g)}
                className={`shrink-0 rounded-full border px-4 py-1.5 text-xs font-medium transition-colors ${
                  params.genre === g
                    ? "border-primary bg-primary/10 font-semibold text-primary"
                    : "border-border text-muted-foreground hover:border-primary/50"
                }`}
              >
                {g === "all" ? t("browse_all") : g}
              </button>
            ))}
          </>
        ) : null}
      </ScrollableRow>

      {data.items.length > 0 ? (
        <div
          className={`grid grid-cols-2 gap-2.5 transition-opacity sm:grid-cols-3 sm:gap-4 lg:grid-cols-5 ${
            isTransitioning ? "opacity-60" : "opacity-100"
          }`}
        >
          {data.items.map((item) => (
            <TitleCard key={`${item.type}-${item.id}`} title={item} />
          ))}
        </div>
      ) : (
        <div className="rounded-xl border border-dashed border-border bg-card/50 p-10 text-center">
          <p className="text-sm font-medium text-foreground">{t("search_noResults")}</p>
          <p className="mt-1 text-xs text-muted-foreground">{t("search_tryDifferent")}</p>
          <Button variant="outline" size="sm" className="mt-4" onClick={handleReset}>
            {t("browse_resetFilters")}
          </Button>
        </div>
      )}

      {totalPages > 1 ? (
        <nav
          aria-label={t("browse_paginationLabel")}
          className="flex flex-wrap items-center justify-center gap-1.5 pt-2"
        >
          <Button
            variant="outline"
            size="sm"
            disabled={params.page <= 1 || isTransitioning}
            onClick={() => goTo({ page: params.page - 1 }, true)}
            className="gap-1"
          >
            <ChevronLeft className="size-4" />
            <span className="hidden sm:inline">{t("browse_previousPage")}</span>
          </Button>

          {paginationTokens.map((token) =>
            typeof token === "number" ? (
              <Button
                key={token}
                variant={token === params.page ? "default" : "outline"}
                size="sm"
                disabled={isTransitioning}
                aria-current={token === params.page ? "page" : undefined}
                aria-label={t("browse_goToPage", { page: token })}
                onClick={() => {
                  if (token !== params.page) goTo({ page: token }, true);
                }}
                className="min-w-9 px-2.5 tabular-nums"
              >
                {token}
              </Button>
            ) : (
              <span
                key={token}
                aria-hidden="true"
                className="px-1.5 text-sm text-muted-foreground select-none"
              >
                …
              </span>
            ),
          )}

          <Button
            variant="outline"
            size="sm"
            disabled={params.page >= totalPages || isTransitioning}
            onClick={() => goTo({ page: params.page + 1 }, true)}
            className="gap-1"
          >
            <span className="hidden sm:inline">{t("browse_nextPage")}</span>
            <ChevronRight className="size-4" />
          </Button>
        </nav>
      ) : null}
    </div>
  );
}
