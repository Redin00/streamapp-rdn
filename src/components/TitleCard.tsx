import { useTranslation } from "@/lib/i18n-hook";
import { Link, useLocation } from "@tanstack/react-router";
import { Star } from "lucide-react";

import { isAnimeSlug, parseAnimeId } from "@/lib/anime/types";
import { getBackTargetFromLocation } from "@/lib/navigation";
import type { TitleSummary } from "@/lib/streaming/types";

export function TitleCard({
  title,
  badge,
  rank,
  backTo,
}: {
  title: TitleSummary;
  badge?: string | undefined;
  rank?: number | undefined;
  backTo?: string | undefined;
}) {
  const { t } = useTranslation();
  const location = useLocation();
  const from = backTo ?? getBackTargetFromLocation(location);
  const anime = isAnimeSlug(title.slug);
  const animeId = anime ? (parseAnimeId(title.slug) ?? title.id) : null;

  const cardInner = (
    <>
      <div className="relative aspect-[2/3] overflow-hidden bg-secondary/40">
        {title.posterUrl ? (
          <img
            src={title.posterUrl}
            alt={`${title.name} poster`}
            loading="lazy"
            className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-105"
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center bg-gradient-to-br from-primary/15 via-card to-muted p-3 text-center text-xs font-medium text-muted-foreground">
            {title.name}
          </div>
        )}
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-20 bg-gradient-to-t from-background/95 via-background/45 to-transparent" />

        <div className="absolute left-1.5 top-1.5 flex items-center gap-1 sm:left-2 sm:top-2">
          {rank !== undefined ? (
            <span className="rounded-md bg-primary px-1.5 py-0.5 font-display text-[10px] font-bold text-primary-foreground shadow-md sm:text-[11px]">
              #{rank}
            </span>
          ) : null}
          <span
            className={`rounded-md px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider backdrop-blur sm:px-2 ${
              anime
                ? "border border-pink-500/40 bg-background/85 text-pink-300"
                : "border border-border/60 bg-background/80 text-foreground/90"
            }`}
          >
            {anime
              ? t("anime_badge")
              : title.type === "tv"
                ? t("titlecard_series")
                : t("titlecard_film")}
          </span>
        </div>

        {title.score > 0 ? (
          <span className="absolute right-1.5 top-1.5 flex items-center gap-0.5 rounded-md bg-background/85 px-1.5 py-0.5 text-[10px] font-semibold text-primary backdrop-blur sm:right-2 sm:top-2 sm:gap-1 sm:text-[11px]">
            <Star className="size-2.5 fill-current sm:size-3" />
            {title.score.toFixed(1)}
          </span>
        ) : null}

        {badge ? (
          <div className="absolute bottom-2 left-2 right-2 flex items-center">
            <span className="max-w-full truncate rounded-md bg-background/85 px-2 py-0.5 text-[10px] font-semibold text-card-foreground backdrop-blur">
              {badge}
            </span>
          </div>
        ) : null}
      </div>
      <div className="space-y-0.5 p-2.5 sm:space-y-1 sm:p-3">
        <h3 className="truncate text-[13px] font-semibold text-card-foreground transition-colors group-hover:text-primary sm:text-sm">
          {title.name}
        </h3>
        <p className="truncate text-[11px] text-muted-foreground sm:text-xs">
          {[title.year || null, ...title.genres.slice(0, 2)].filter(Boolean).join(" · ")}
        </p>
      </div>
    </>
  );

  if (anime && animeId !== null) {
    return (
      <Link
        to="/anime/$id"
        params={{ id: String(animeId) }}
        search={from ? { from } : {}}
        className="group block min-w-0 overflow-hidden rounded-xl border border-pink-500/30 bg-card transition-all duration-300 hover:-translate-y-1 hover:border-pink-400/70"
      >
        {cardInner}
      </Link>
    );
  }

  return (
    <Link
      to="/title/$id"
      params={{ id: title.slug }}
      search={from ? { from } : {}}
      className="group block min-w-0 overflow-hidden rounded-xl border border-border/80 bg-card transition-all duration-300 hover:-translate-y-1 hover:border-primary/60 hover:shadow-[0_14px_34px_-14px_rgba(99,102,241,0.35)]"
    >
      {cardInner}
    </Link>
  );
}
