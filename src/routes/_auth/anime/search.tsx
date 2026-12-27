import { queryOptions, useQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { ChevronLeft, ChevronRight, Loader2, Search, Sparkles, X } from "lucide-react";
import { useEffect, useState } from "react";
import { z } from "zod";

import { AnimeCard } from "@/components/AnimeCard";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { searchAnime } from "@/lib/anime.functions";
import { useTranslation } from "@/lib/i18n-hook";

const animeSearchSchema = z.object({
  q: z.string().max(120).optional().catch(undefined),
  page: z.coerce.number().int().min(1).max(20).optional().catch(1),
});

const POPULAR_QUERIES = [
  "Frieren",
  "One Piece",
  "Jujutsu Kaisen",
  "Solo Leveling",
  "Attack on Titan",
  "Chainsaw Man",
  "Demon Slayer",
  "Naruto",
] as const;

const animeSearchQuery = (q: string, page: number) =>
  queryOptions({
    queryKey: ["anime-search", q, page],
    queryFn: () => searchAnime({ data: { query: q, page, limit: 24 } }),
    staleTime: 2 * 60_000,
  });

export const Route = createFileRoute("/_auth/anime/search")({
  validateSearch: animeSearchSchema,
  head: () => ({
    meta: [{ title: "StreamApp · アニメ Search Anime" }],
  }),
  loaderDeps: ({ search }) => ({
    q: (search.q ?? "").trim(),
    page: search.page ?? 1,
  }),
  loader: async ({ context, deps }) => {
    if (deps.q.length >= 2) {
      await context.queryClient.ensureQueryData(animeSearchQuery(deps.q, deps.page));
    }
  },
  component: AnimeSearchPage,
});

function AnimeSearchPage() {
  const { t } = useTranslation();
  const navigate = useNavigate({ from: "/anime/search" });
  const search = Route.useSearch();

  const urlQuery = (search.q ?? "").trim();
  const page = search.page ?? 1;
  const [inputValue, setInputValue] = useState(urlQuery);

  useEffect(() => {
    setInputValue(urlQuery);
  }, [urlQuery]);

  useEffect(() => {
    const trimmed = inputValue.trim();
    if (trimmed === urlQuery) return;
    const timer = window.setTimeout(() => {
      void navigate({
        search: trimmed ? { q: trimmed, page: 1 } : {},
        replace: true,
      });
    }, 320);
    return () => window.clearTimeout(timer);
  }, [inputValue, urlQuery, navigate]);

  const queryState = useQuery({
    ...animeSearchQuery(urlQuery, page),
    enabled: urlQuery.length >= 2,
  });

  const backTarget = urlQuery
    ? `/anime/search?q=${encodeURIComponent(urlQuery)}${page > 1 ? `&page=${page}` : ""}`
    : "/anime/search";

  function selectQuery(q: string) {
    setInputValue(q);
    void navigate({ search: { q, page: 1 }, replace: true });
  }

  function clearSearch() {
    setInputValue("");
    void navigate({ search: {}, replace: true });
  }

  return (
    <div className="min-w-0 space-y-6">
      <div className="space-y-1">
        <h1 className="font-display text-3xl font-bold tracking-tight text-foreground">
          {t("anime_searchTitle")}
        </h1>
        <p className="text-sm text-muted-foreground">{t("anime_searchSub")}</p>
      </div>

      <form
        onSubmit={(ev) => {
          ev.preventDefault();
          const trimmed = inputValue.trim();
          void navigate({
            search: trimmed ? { q: trimmed, page: 1 } : {},
            replace: true,
          });
        }}
        className="relative max-w-2xl"
      >
        <Search className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-primary" />
        <Input
          value={inputValue}
          onChange={(ev) => setInputValue(ev.target.value)}
          placeholder={t("anime_searchPlaceholder")}
          className="h-12 border-primary/35 bg-card pl-10 pr-10 text-base sm:text-sm"
          autoComplete="off"
        />
        {inputValue ? (
          <button
            type="button"
            onClick={clearSearch}
            aria-label={t("anime_resetFilters")}
            className="absolute right-3 top-1/2 -translate-y-1/2 rounded-full p-1 text-muted-foreground hover:bg-secondary hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        ) : null}
      </form>

      {urlQuery.length < 2 ? (
        <div className="space-y-4 rounded-2xl border border-border/80 bg-card/60 p-6">
          <p className="text-sm text-muted-foreground">{t("anime_searchPrompt")}</p>
          <div className="space-y-2">
            <p className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-accent">
              <Sparkles className="size-3.5" />
              {t("anime_searchPopularLabel")}
            </p>
            <div className="flex flex-wrap gap-2">
              {POPULAR_QUERIES.map((chip) => (
                <button
                  key={chip}
                  type="button"
                  onClick={() => selectQuery(chip)}
                  className="rounded-full border border-border/80 bg-secondary/70 px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:border-primary/60 hover:bg-primary/15 hover:text-primary"
                >
                  {chip}
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : queryState.isPending ? (
        <div className="flex items-center justify-center gap-2 rounded-xl border border-border bg-card p-16 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin text-primary" />
          <span>{t("misc_loading")}</span>
        </div>
      ) : queryState.data && queryState.data.items.length > 0 ? (
        <div className="space-y-6">
          <p className="text-xs font-medium text-muted-foreground">
            {t("anime_resultsCount", {
              count: queryState.data.total || queryState.data.items.length,
            })}
          </p>
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
            {queryState.data.items.map((anime) => (
              <AnimeCard key={anime.anilistId} anime={anime} backTo={backTarget} />
            ))}
          </div>

          {page > 1 || queryState.data.hasMore ? (
            <div className="flex items-center justify-center gap-3">
              <Button
                variant="outline"
                size="sm"
                disabled={page <= 1}
                onClick={() =>
                  void navigate({ search: { q: urlQuery, page: Math.max(1, page - 1) } })
                }
                className="gap-1"
              >
                <ChevronLeft className="size-4" />
                {t("browse_previousPage")}
              </Button>
              <span className="text-xs font-medium text-muted-foreground">{page}</span>
              <Button
                variant="outline"
                size="sm"
                disabled={!queryState.data.hasMore}
                onClick={() => void navigate({ search: { q: urlQuery, page: page + 1 } })}
                className="gap-1"
              >
                {t("browse_nextPage")}
                <ChevronRight className="size-4" />
              </Button>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="rounded-2xl border border-dashed border-border p-12 text-center text-sm text-muted-foreground">
          {t("anime_searchNoResults", { query: urlQuery })}
        </div>
      )}
    </div>
  );
}
