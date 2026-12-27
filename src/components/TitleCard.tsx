import { useTranslation } from "@/lib/i18n-hook";
import { Link, useLocation } from "@tanstack/react-router";
import { Star } from "lucide-react";

import { isAnimeSlug, parseAnimeId } from "@/lib/anime/types";
import { getBackTargetFromLocation } from "@/lib/navigation";
import type { TitleSummary } from "@/lib/streaming/types";

export function TitleCard({
  title,
  badge,
  backTo,
}: {
  title: TitleSummary;
  badge?: string | undefined;
  backTo?: string | undefined;
}) {
  const { t } = useTranslation();
  const location = useLocation();
  const from = backTo ?? getBackTargetFromLocation(location);
  const anime = isAnimeSlug(title.slug);
  const animeId = anime ? (parseAnimeId(title.slug) ?? title.id) : null;

  const cardInner = (
    <>
      <div className="relative aspect-[2/3] overflow-hidden">
        <img
          src={title.posterUrl}
          alt={`${title.name} poster`}
          loading="lazy"
          className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-105"
        />
        <span
          className={`absolute left-2 top-2 rounded-md px-2 py-0.5 text-[11px] font-medium uppercase tracking-wide backdrop-blur ${
            anime
              ? "border border-pink-500/40 bg-background/85 font-semibold text-pink-300"
              : "bg-background/80 text-muted-foreground"
          }`}
        >
          {anime
            ? t("anime_badge")
            : title.type === "tv"
              ? t("titlecard_series")
              : t("titlecard_film")}
        </span>
        <span className="absolute right-2 top-2 flex items-center gap-1 rounded-md bg-background/80 px-2 py-0.5 text-[11px] font-semibold text-primary backdrop-blur">
          <Star className="size-3 fill-current" />
          {title.score.toFixed(1)}
        </span>
        {badge ? (
          <span className="absolute bottom-2 left-2 max-w-[calc(100%-1rem)] truncate rounded-md bg-background/80 px-2 py-0.5 text-[11px] font-semibold text-card-foreground backdrop-blur">
            {badge}
          </span>
        ) : null}
      </div>
      <div className="space-y-1 p-3">
        <h3 className="truncate text-sm font-semibold text-card-foreground">{title.name}</h3>
        <p className="truncate text-xs text-muted-foreground">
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
        className="group block min-w-0 overflow-hidden rounded-xl border border-pink-500/30 bg-card transition-transform duration-300 hover:-translate-y-1 hover:border-pink-400/70"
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
      className="group block min-w-0 overflow-hidden rounded-xl border border-border bg-card transition-transform duration-300 hover:-translate-y-1 hover:border-primary/60"
    >
      {cardInner}
    </Link>
  );
}
