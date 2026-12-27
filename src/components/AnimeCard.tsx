import { Link, useLocation } from "@tanstack/react-router";
import { Star } from "lucide-react";

import { type AnimeSummary, formatAnimeFormat, formatAnimeGenre } from "@/lib/anime/types";
import { useTranslation } from "@/lib/i18n-hook";
import { getBackTargetFromLocation } from "@/lib/navigation";

export function AnimeCard({
  anime,
  rank,
  backTo,
}: {
  anime: AnimeSummary;
  rank?: number | undefined;
  backTo?: string | undefined;
}) {
  const location = useLocation();
  const { locale } = useTranslation();
  const from = backTo ?? getBackTargetFromLocation(location);
  const displayTitle = locale === "it" && anime.italianTitle ? anime.italianTitle : anime.title;

  return (
    <Link
      to="/anime/$id"
      params={{ id: String(anime.anilistId) }}
      search={from ? { from } : {}}
      className="anime-card-glow group block min-w-0 overflow-hidden rounded-xl border border-border/80 bg-card hover:-translate-y-1"
    >
      <div className="relative aspect-[2/3] overflow-hidden bg-secondary/40">
        {anime.poster ? (
          <img
            src={anime.poster}
            alt={`${anime.title} poster`}
            loading="lazy"
            className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-105"
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center bg-gradient-to-br from-primary/20 via-card to-accent/15 p-3 text-center text-xs font-medium text-muted-foreground">
            {anime.title}
          </div>
        )}
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-20 bg-gradient-to-t from-background/95 via-background/50 to-transparent" />

        <div className="absolute left-2 top-2 flex items-center gap-1">
          {rank !== undefined ? (
            <span className="rounded-md bg-primary px-1.5 py-0.5 font-display text-[11px] font-bold text-primary-foreground shadow-md">
              #{rank}
            </span>
          ) : null}
          <span className="rounded-md border border-border/70 bg-background/80 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-foreground/90 backdrop-blur">
            {formatAnimeFormat(anime.format || "TV", locale)}
          </span>
        </div>

        {anime.score > 0 ? (
          <span className="absolute right-2 top-2 flex items-center gap-1 rounded-md bg-background/85 px-1.5 py-0.5 text-[11px] font-semibold text-accent backdrop-blur">
            <Star className="size-3 fill-current" />
            {anime.score.toFixed(1)}
          </span>
        ) : null}

        <div className="absolute bottom-2 left-2 right-2 flex flex-wrap items-center gap-1">
          {anime.episodes.sub > 0 ? (
            <span className="rounded bg-accent/20 px-1.5 py-0.5 text-[10px] font-semibold tracking-wide text-accent ring-1 ring-accent/40 backdrop-blur-sm">
              SUB {anime.episodes.sub}
            </span>
          ) : null}
          {anime.episodes.dub > 0 ? (
            <span className="rounded bg-primary/20 px-1.5 py-0.5 text-[10px] font-semibold tracking-wide text-primary ring-1 ring-primary/40 backdrop-blur-sm">
              DUB {anime.episodes.dub}
            </span>
          ) : null}
        </div>
      </div>

      <div className="space-y-1 p-3">
        <h3 className="truncate text-sm font-semibold text-card-foreground transition-colors group-hover:text-primary">
          {displayTitle}
        </h3>
        {anime.nativeTitle ? (
          <p className="truncate text-[11px] text-muted-foreground/80">{anime.nativeTitle}</p>
        ) : null}
        <p className="truncate text-xs text-muted-foreground">
          {[
            anime.year > 0 ? anime.year : null,
            ...anime.genres.slice(0, 2).map((g) => formatAnimeGenre(g, locale)),
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      </div>
    </Link>
  );
}
