import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Search as SearchIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { z } from "zod";
import { useTranslation } from "@/lib/i18n-hook";

import { TitleCard } from "@/components/TitleCard";
import { searchTitles } from "@/lib/streaming.functions";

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
          "Search films and series by name or genre and open full details, seasons and episodes.",
      },
      { property: "og:title", content: "Search Titles - StreamApp - Rdn" },
      {
        property: "og:description",
        content: "Find any film or series by name or genre in seconds.",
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
  const run = useServerFn(searchTitles);

  useEffect(() => {
    setTerm(query);
  }, [query]);

  const { data, isFetching } = useQuery({
    queryKey: ["search", query, locale],
    queryFn: () => run({ data: { query, lang: locale } }),
    enabled: query.length > 0,
    staleTime: 60_000,
  });

  return (
    <div className="min-w-0 space-y-8">
      <div>
        <h1 className="font-display text-3xl font-semibold text-foreground">
          {t("search_search")}
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">{t("search_placeholder")}</p>
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          const trimmed = term.trim();
          void navigate({
            search: { q: trimmed || undefined },
          });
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
            className="w-full rounded-md border border-input bg-card py-2.5 pl-10 pr-3 text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground focus:border-primary"
          />
        </div>
        <button
          type="submit"
          className="shrink-0 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 sm:px-5"
        >
          {t("search_search")}
        </button>
      </form>

      {isFetching ? <p className="text-sm text-muted-foreground">{t("search_searching")}</p> : null}

      {data && data.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {t("search_nothingMatched")} "{query}".
        </p>
      ) : null}

      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">
        {(data ?? []).map((t) => (
          <TitleCard key={t.id} title={t} />
        ))}
      </div>
    </div>
  );
}
