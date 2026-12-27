import { queryOptions, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { CalendarClock, Clock, Info, Play, Sparkles } from "lucide-react";
import { useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { getAnimeSchedule } from "@/lib/anime.functions";
import type { AnimeAudioLang, AnimeScheduleItem } from "@/lib/anime/types";
import { useTranslation } from "@/lib/i18n-hook";

const animeScheduleQuery = queryOptions({
  queryKey: ["anime-schedule"],
  queryFn: () => getAnimeSchedule(),
  staleTime: 5 * 60_000,
});

export const Route = createFileRoute("/_auth/anime/schedule")({
  head: () => ({
    meta: [{ title: "StreamApp · アニメ Airing Schedule" }],
  }),
  loader: async ({ context }) => {
    await context.queryClient.ensureQueryData(animeScheduleQuery);
  },
  component: AnimeSchedulePage,
});

function localDayKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function AnimeSchedulePage() {
  const { t, locale } = useTranslation();
  const { data: schedule } = useSuspenseQuery(animeScheduleQuery);
  const [kindFilter, setKindFilter] = useState<"all" | AnimeAudioLang>("all");

  const filtered = useMemo(
    () => (kindFilter === "all" ? schedule : schedule.filter((item) => item.kind === kindFilter)),
    [schedule, kindFilter],
  );

  const grouped = useMemo(() => {
    const map = new Map<string, { date: Date; items: AnimeScheduleItem[] }>();
    for (const item of filtered) {
      const parsed = new Date(item.airingAt);
      const valid = !Number.isNaN(parsed.getTime()) ? parsed : new Date();
      const key = localDayKey(valid);
      const bucket = map.get(key);
      if (bucket) {
        bucket.items.push(item);
      } else {
        map.set(key, { date: valid, items: [item] });
      }
    }
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [filtered]);

  const now = new Date();
  const todayKey = localDayKey(now);
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const tomorrowKey = localDayKey(tomorrow);

  function formatDayHeading(key: string, date: Date): string {
    const formatted = new Intl.DateTimeFormat(locale === "it" ? "it-IT" : "en-US", {
      weekday: "long",
      day: "numeric",
      month: "long",
    }).format(date);
    if (key === todayKey) return `${t("anime_scheduleToday")} · ${formatted}`;
    if (key === tomorrowKey) return `${t("anime_scheduleTomorrow")} · ${formatted}`;
    return formatted;
  }

  function formatClock(iso: string): string {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "--:--";
    return new Intl.DateTimeFormat(locale === "it" ? "it-IT" : "en-US", {
      hour: "2-digit",
      minute: "2-digit",
    }).format(d);
  }

  return (
    <div className="min-w-0 space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-2">
            <CalendarClock className="size-6 text-primary" />
            <h1 className="font-display text-3xl font-bold tracking-tight text-foreground">
              {t("anime_scheduleTitle")}
            </h1>
          </div>
          <p className="text-sm text-muted-foreground">{t("anime_scheduleSub")}</p>
        </div>

        <div className="inline-flex rounded-lg border border-border bg-card p-1">
          {(
            [
              ["all", t("anime_scheduleAll")],
              ["sub", "SUB"],
              ["dub", "DUB"],
            ] as const
          ).map(([val, label]) => (
            <button
              key={val}
              type="button"
              onClick={() => setKindFilter(val)}
              className={`rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
                kindFilter === val
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {grouped.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-border p-12 text-center text-sm text-muted-foreground">
          {t("anime_scheduleEmpty")}
        </div>
      ) : (
        <div className="space-y-8">
          {grouped.map(([dayKey, group]) => (
            <section key={dayKey} className="space-y-3">
              <div className="flex items-center gap-2 border-b border-border/70 pb-2">
                <Sparkles className="size-4 text-accent" />
                <h2 className="font-display text-lg font-semibold capitalize text-foreground">
                  {formatDayHeading(dayKey, group.date)}
                </h2>
                <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                  {group.items.length}
                </span>
              </div>

              <div className="grid gap-3 md:grid-cols-2">
                {group.items.map((item) => (
                  <div
                    key={`${item.anilistId}-${item.episode}-${item.kind}-${item.airingAt}`}
                    className="flex min-w-0 items-center gap-3 rounded-xl border border-border/80 bg-card/85 p-3 transition-colors hover:border-primary/50"
                  >
                    <div className="flex w-14 shrink-0 flex-col items-center justify-center rounded-lg border border-border/70 bg-background/60 py-2 text-center">
                      <Clock className="mb-0.5 size-3 text-accent" />
                      <span className="font-mono text-xs font-bold text-foreground">
                        {formatClock(item.airingAt)}
                      </span>
                    </div>

                    {item.poster ? (
                      <Link
                        to="/anime/$id"
                        params={{ id: String(item.anilistId) }}
                        search={{ from: "/anime/schedule" }}
                        className="shrink-0 overflow-hidden rounded-lg"
                      >
                        <img
                          src={item.poster}
                          alt={item.title}
                          loading="lazy"
                          className="h-16 w-11 object-cover"
                        />
                      </Link>
                    ) : null}

                    <div className="min-w-0 flex-1 space-y-1">
                      <Link
                        to="/anime/$id"
                        params={{ id: String(item.anilistId) }}
                        search={{ from: "/anime/schedule" }}
                        className="block truncate text-sm font-semibold text-card-foreground hover:text-primary"
                      >
                        {item.title}
                      </Link>
                      {item.nativeTitle ? (
                        <p className="truncate text-[11px] text-muted-foreground/80">
                          {item.nativeTitle}
                        </p>
                      ) : null}
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="rounded bg-secondary px-1.5 py-0.5 text-[11px] font-semibold text-foreground">
                          {t("anime_epShort", { ep: item.episode })}
                        </span>
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-bold uppercase ${
                            item.kind === "dub"
                              ? "bg-primary/20 text-primary"
                              : "bg-accent/20 text-accent"
                          }`}
                        >
                          {item.kind}
                        </span>
                        {item.final ? (
                          <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-bold text-amber-300">
                            {t("anime_scheduleFinale")}
                          </span>
                        ) : null}
                        {item.delayed ? (
                          <span className="rounded bg-destructive/20 px-1.5 py-0.5 text-[10px] font-semibold text-destructive">
                            {t("anime_scheduleDelayed")}
                          </span>
                        ) : null}
                      </div>
                    </div>

                    <div className="shrink-0">
                      {item.onAniPm ? (
                        <Button asChild size="sm" className="gap-1.5">
                          <Link
                            to="/anime/watch/$id"
                            params={{ id: String(item.anilistId) }}
                            search={{
                              ep: item.episode,
                              lang: item.kind,
                              from: "/anime/schedule",
                            }}
                          >
                            <Play className="size-3.5 fill-current" />
                            <span className="hidden sm:inline">{t("anime_scheduleAvailable")}</span>
                          </Link>
                        </Button>
                      ) : (
                        <Button asChild size="sm" variant="secondary" className="gap-1.5">
                          <Link
                            to="/anime/$id"
                            params={{ id: String(item.anilistId) }}
                            search={{ from: "/anime/schedule" }}
                          >
                            <Info className="size-3.5" />
                            <span className="hidden sm:inline">{t("anime_details")}</span>
                          </Link>
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
