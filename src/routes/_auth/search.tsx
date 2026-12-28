import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Film, Search as SearchIcon, Sparkles, User, Users } from "lucide-react";
import { useEffect, useState } from "react";
import { z } from "zod";
import { useTranslation } from "@/lib/i18n-hook";

import { ScrollableRow } from "@/components/ScrollableRow";
import { TitleCard } from "@/components/TitleCard";
import { searchPeople, searchTitles } from "@/lib/streaming.functions";

const POPULAR_SEARCHES = [
  "Dune",
  "Breaking Bad",
  "Interstellar",
  "Christopher Nolan",
  "Inception",
  "The Bear",
  "Oppenheimer",
  "Stranger Things",
] as const;

const searchSchema = z.object({
  q: z.string().max(120).optional(),
});

export const Route = createFileRoute("/_auth/search")({
  validateSearch: (search: Record<string, unknown>) => {
    const parsed = searchSchema.safeParse(search);
    return parsed.success ? parsed.data : {};
  },
  head: () => ({
    meta: [
      { title: "Search Titles - StreamApp - Rdn" },
      {
        name: "description",
        content:
          "Search films, series, actors and directors by name and open full details, seasons and episodes.",
      },
      { property: "og:title", content: "Search Titles - StreamApp - Rdn" },
      {
        property: "og:description",
        content: "Find any film, series, actor or director in seconds.",
      },
    ],
  }),
  component: SearchPage,
});

function SearchPage() {
  const { t, locale } = useTranslation();
  const { q } = Route.useSearch();
  const navigate = Route.useNavigate();
  const query = q?.trim() ?? "";
  const [term, setTerm] = useState(query);
  const runTitles = useServerFn(searchTitles);
  const runPeople = useServerFn(searchPeople);

  useEffect(() => {
    setTerm(query);
  }, [query]);

  const { data: titles, isFetching: fetchingTitles } = useQuery({
    queryKey: ["search", query, locale],
    queryFn: () => runTitles({ data: { query, lang: locale } }),
    enabled: query.length > 0,
    staleTime: 60_000,
  });

  const { data: people, isFetching: fetchingPeople } = useQuery({
    queryKey: ["search-people", query, locale],
    queryFn: () => runPeople({ data: { query, lang: locale } }),
    enabled: query.length >= 2,
    staleTime: 60_000,
  });

  const isFetching = fetchingTitles || fetchingPeople;
  const hasTitles = (titles?.length ?? 0) > 0;
  const hasPeople = (people?.length ?? 0) > 0;
  const nothingMatched = query.length > 0 && !isFetching && !hasTitles && !hasPeople;
  const currentSearchBack = query ? `/search?q=${encodeURIComponent(query)}` : "/search";

  function submitQuery(value: string) {
    const trimmed = value.trim();
    setTerm(trimmed);
    void navigate({
      search: { q: trimmed || undefined },
    });
  }

  function formatDepartment(dept: string): string {
    switch (dept) {
      case "Acting":
        return t("person_deptActing");
      case "Directing":
        return t("person_deptDirecting");
      case "Writing":
        return t("person_deptWriting");
      case "Production":
        return t("person_deptProduction");
      default:
        return dept;
    }
  }

  return (
    <div className="min-w-0 space-y-8">
      <div>
        <h1 className="font-display text-3xl font-semibold text-foreground">
          {t("search_search")}
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">{t("search_prompt")}</p>
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          submitQuery(term);
        }}
        className="flex gap-2"
      >
        <div className="relative min-w-0 flex-1">
          <SearchIcon className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <input
            value={term}
            onChange={(e) => setTerm(e.target.value)}
            placeholder={t("search_placeholder")}
            aria-label={t("search_search")}
            className="w-full rounded-md border border-input bg-card py-2.5 pl-10 pr-3 text-base text-foreground outline-none transition-colors placeholder:text-muted-foreground focus:border-primary sm:text-sm"
          />
        </div>
        <button
          type="submit"
          className="shrink-0 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 sm:px-5"
        >
          {t("search_search")}
        </button>
      </form>

      {!query ? (
        <section className="space-y-3 rounded-xl border border-border/80 bg-card/60 p-5">
          <h2 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            <Sparkles className="size-3.5 text-primary" />
            {t("search_popularLabel")}
          </h2>
          <div className="flex flex-wrap gap-2">
            {POPULAR_SEARCHES.map((suggestion) => (
              <button
                key={suggestion}
                type="button"
                onClick={() => submitQuery(suggestion)}
                className="rounded-full border border-border bg-background/70 px-3.5 py-1.5 text-xs font-medium text-foreground transition-colors hover:border-primary/60 hover:bg-primary/10 hover:text-primary"
              >
                {suggestion}
              </button>
            ))}
          </div>
        </section>
      ) : null}

      {isFetching ? <p className="text-sm text-muted-foreground">{t("search_searching")}</p> : null}

      {nothingMatched ? (
        <div className="rounded-xl border border-dashed border-border bg-card/50 p-8 text-center">
          <p className="text-sm font-medium text-foreground">
            {t("search_nothingMatched")} &ldquo;{query}&rdquo;.
          </p>
          <p className="mt-1 text-xs text-muted-foreground">{t("search_tryDifferent")}</p>
        </div>
      ) : null}

      {hasPeople ? (
        <section className="space-y-3">
          <h2 className="flex items-center gap-2 font-display text-lg font-semibold text-foreground">
            <Users className="size-4 text-primary" />
            {t("search_peopleHeading")}
          </h2>
          <ScrollableRow>
            {(people ?? []).map((person) => (
              <Link
                key={person.id}
                to="/person/$id"
                params={{ id: String(person.id) }}
                search={{ from: currentSearchBack }}
                className="group flex w-52 shrink-0 items-center gap-2.5 rounded-xl border border-border/80 bg-card p-2.5 transition-colors hover:border-primary/60 sm:w-60 sm:gap-3 sm:p-3"
              >
                {person.profileUrl ? (
                  <img
                    src={person.profileUrl}
                    alt={person.name}
                    loading="lazy"
                    className="size-12 shrink-0 rounded-full object-cover"
                  />
                ) : (
                  <span className="flex size-12 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
                    <User className="size-5" />
                  </span>
                )}
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold text-card-foreground transition-colors group-hover:text-primary">
                    {person.name}
                  </p>
                  {person.department ? (
                    <p className="truncate text-[11px] font-medium text-primary/90">
                      {formatDepartment(person.department)}
                    </p>
                  ) : null}
                  {person.knownFor.length > 0 ? (
                    <p className="truncate text-[11px] text-muted-foreground">
                      {person.knownFor.join(", ")}
                    </p>
                  ) : null}
                </div>
              </Link>
            ))}
          </ScrollableRow>
        </section>
      ) : null}

      {hasTitles ? (
        <section className="space-y-3">
          <h2 className="flex items-center gap-2 font-display text-lg font-semibold text-foreground">
            <Film className="size-4 text-primary" />
            {t("search_titlesHeading")}
            <span className="text-xs font-normal text-muted-foreground">
              ({titles?.length ?? 0})
            </span>
          </h2>
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 sm:gap-4 lg:grid-cols-5">
            {(titles ?? []).map((item) => (
              <TitleCard key={`${item.type}-${item.id}`} title={item} backTo={currentSearchBack} />
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}
