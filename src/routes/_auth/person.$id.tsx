import { createFileRoute, notFound, useRouter } from "@tanstack/react-router";
import { queryOptions, useSuspenseQuery } from "@tanstack/react-query";
import { ArrowLeft, Calendar, Film, MapPin, User } from "lucide-react";
import { useMemo, useState } from "react";
import { z } from "zod";

import { TitleCard } from "@/components/TitleCard";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useTranslation } from "@/lib/i18n-hook";
import { sanitizeBackTarget } from "@/lib/navigation";
import { getPerson } from "@/lib/streaming.functions";
import type { PersonDepartment } from "@/lib/streaming/types";

const personSearchSchema = z.object({
  from: z.string().max(500).optional(),
});

const personQuery = (id: number, lang: "it" | "en") =>
  queryOptions({
    queryKey: ["person", id, lang],
    queryFn: () => getPerson({ data: { id, lang } }),
  });

export const Route = createFileRoute("/_auth/person/$id")({
  validateSearch: (search: Record<string, unknown>): { from?: string | undefined } => {
    const parsed = personSearchSchema.safeParse(search);
    if (!parsed.success) return {};
    const from = sanitizeBackTarget(parsed.data.from, { allowTitle: true });
    return from ? { from } : {};
  },
  loader: async ({ context, params }) => {
    const numericId = Number(params.id);
    if (!Number.isInteger(numericId) || numericId <= 0) throw notFound();
    const lang = (context as { initialLocale?: "it" | "en" }).initialLocale ?? "it";
    const person = await context.queryClient.ensureQueryData(personQuery(numericId, lang));
    if (!person) throw notFound();
    return { name: person.name, biography: person.biography };
  },
  head: ({ loaderData }) => {
    if (!loaderData) {
      return {
        meta: [
          { title: "Person unavailable - StreamApp - Rdn" },
          { name: "robots", content: "noindex" },
        ],
      };
    }
    const pageTitle = `${loaderData.name} - StreamApp - Rdn`;
    const desc = loaderData.biography.slice(0, 155);
    return {
      meta: [
        { title: pageTitle },
        { name: "description", content: desc },
        { property: "og:title", content: pageTitle },
        { property: "og:description", content: desc },
      ],
    };
  },
  component: PersonPage,
});

type MediaFilter = "all" | "movie" | "tv";
type RoleFilter = "all" | "acting" | "directing";
type SortOption = "popular" | "newest" | "rating";

function formatDate(raw: string | null, locale: "it" | "en"): string | null {
  if (!raw) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw;
  return new Intl.DateTimeFormat(locale === "it" ? "it-IT" : "en-US", {
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(parsed);
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  const first = parts[0]?.[0] ?? "";
  const second = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? "") : "";
  return `${first}${second}`.toUpperCase();
}

function PersonPage() {
  const { id } = Route.useParams();
  const { from } = Route.useSearch();
  const safeFrom = sanitizeBackTarget(from, { allowTitle: true });
  const router = useRouter();
  const navigate = Route.useNavigate();
  const { t, locale } = useTranslation();
  const numericId = Number(id);
  const { data: person } = useSuspenseQuery(personQuery(numericId, locale));

  const [bioExpanded, setBioExpanded] = useState(false);
  const [mediaFilter, setMediaFilter] = useState<MediaFilter>("all");
  const [roleFilter, setRoleFilter] = useState<RoleFilter>("all");
  const [sortBy, setSortBy] = useState<SortOption>("popular");

  const hasActing = useMemo(
    () => person?.credits.some((c) => c.departments.includes("acting")) ?? false,
    [person],
  );
  const hasDirecting = useMemo(
    () => person?.credits.some((c) => c.departments.includes("directing")) ?? false,
    [person],
  );

  const filteredCredits = useMemo(() => {
    if (!person) return [];
    const list = person.credits.filter((item) => {
      if (mediaFilter !== "all" && item.type !== mediaFilter) return false;
      if (roleFilter !== "all" && !item.departments.includes(roleFilter as PersonDepartment)) {
        return false;
      }
      return true;
    });
    const sorted = [...list];
    if (sortBy === "newest") {
      sorted.sort((a, b) => (b.year || 0) - (a.year || 0) || b.popularity - a.popularity);
    } else if (sortBy === "rating") {
      sorted.sort((a, b) => b.score - a.score || b.popularity - a.popularity);
    } else {
      sorted.sort((a, b) => b.popularity - a.popularity || (b.year || 0) - (a.year || 0));
    }
    return sorted;
  }, [person, mediaFilter, roleFilter, sortBy]);

  if (!person) return null;

  const birthDate = formatDate(person.birthday, locale);
  const deathDate = formatDate(person.deathday, locale);
  const bioTooLong = person.biography.length > 480;
  const displayedBio =
    bioTooLong && !bioExpanded
      ? `${person.biography.slice(0, 480).trimEnd()}...`
      : person.biography;

  const departmentLabel =
    person.knownForDepartment === "Directing"
      ? t("person_deptDirecting")
      : person.knownForDepartment === "Acting"
        ? t("person_deptActing")
        : person.knownForDepartment === "Writing"
          ? t("person_deptWriting")
          : person.knownForDepartment === "Production"
            ? t("person_deptProduction")
            : person.knownForDepartment;

  return (
    <div className="min-w-0 space-y-8">
      <button
        type="button"
        onClick={() => {
          if (safeFrom) {
            void router.navigate({ href: safeFrom });
          } else {
            void navigate({ to: "/browse" });
          }
        }}
        className="inline-flex items-center gap-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground"
      >
        <ArrowLeft className="size-4" />
        <span>{t("nav_back")}</span>
      </button>

      <section className="rounded-2xl border border-border bg-card p-6 md:p-8">
        <div className="flex flex-col gap-6 md:flex-row md:items-start">
          <div className="mx-auto w-36 shrink-0 overflow-hidden rounded-xl border border-border bg-muted md:mx-0 md:w-44">
            {person.profileUrl ? (
              <img
                src={person.profileUrl}
                alt={person.name}
                className="aspect-[2/3] w-full object-cover"
              />
            ) : (
              <div className="flex aspect-[2/3] w-full flex-col items-center justify-center gap-2 text-muted-foreground">
                <User className="size-10 opacity-60" />
                <span className="font-display text-lg font-semibold">
                  {getInitials(person.name)}
                </span>
              </div>
            )}
          </div>

          <div className="min-w-0 flex-1 space-y-4">
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-2.5">
                <h1 className="break-words font-display text-2xl font-semibold text-foreground sm:text-3xl md:text-4xl">
                  {person.name}
                </h1>
                {departmentLabel ? (
                  <Badge variant="secondary" className="text-xs">
                    {departmentLabel}
                  </Badge>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-sm text-muted-foreground">
                {birthDate ? (
                  <span className="inline-flex items-center gap-1.5">
                    <Calendar className="size-3.5 text-primary" />
                    <span>{deathDate ? `${birthDate} — ${deathDate}` : birthDate}</span>
                  </span>
                ) : null}
                {person.placeOfBirth ? (
                  <span className="inline-flex items-center gap-1.5">
                    <MapPin className="size-3.5 text-primary" />
                    <span>{person.placeOfBirth}</span>
                  </span>
                ) : null}
                <span className="inline-flex items-center gap-1.5">
                  <Film className="size-3.5 text-primary" />
                  <span>{t("person_creditsCount", { count: person.credits.length })}</span>
                </span>
              </div>
            </div>

            <div className="space-y-2">
              <h2 className="font-display text-sm font-semibold uppercase tracking-wider text-muted-foreground">
                {t("person_biography")}
              </h2>
              {person.biography ? (
                <>
                  <p className="break-words whitespace-pre-line text-sm leading-relaxed text-card-foreground/90">
                    {displayedBio}
                  </p>
                  {bioTooLong ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setBioExpanded((prev) => !prev)}
                      className="h-7 px-2 text-xs text-primary hover:text-primary"
                    >
                      {bioExpanded ? t("person_showLess") : t("person_readMore")}
                    </Button>
                  ) : null}
                </>
              ) : (
                <p className="text-sm text-muted-foreground">{t("person_noBio")}</p>
              )}
            </div>
          </div>
        </div>
      </section>

      <section className="space-y-4">
        <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
          <h2 className="font-display text-xl font-semibold text-foreground">
            {t("person_filmography")}
            <span className="ml-2 text-sm font-normal text-muted-foreground">
              ({filteredCredits.length})
            </span>
          </h2>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex flex-wrap items-center gap-1 rounded-lg border border-border bg-card p-1">
              {(
                [
                  ["all", t("person_filterAll")],
                  ["movie", t("dashboard_films")],
                  ["tv", t("dashboard_series")],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => setMediaFilter(value)}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                    mediaFilter === value
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {hasActing && hasDirecting ? (
              <div className="flex flex-wrap items-center gap-1 rounded-lg border border-border bg-card p-1">
                {(
                  [
                    ["all", t("person_roleAll")],
                    ["acting", t("person_roleActing")],
                    ["directing", t("person_roleDirecting")],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => setRoleFilter(value)}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                      roleFilter === value
                        ? "bg-primary text-primary-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            ) : null}

            <div className="flex flex-wrap items-center gap-1 rounded-lg border border-border bg-card p-1">
              {(
                [
                  ["popular", t("person_sortPopular")],
                  ["newest", t("person_sortNewest")],
                  ["rating", t("person_sortRating")],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => setSortBy(value)}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                    sortBy === value
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {filteredCredits.length > 0 ? (
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">
            {filteredCredits.map((credit) => {
              const roleBadge = credit.character || credit.job || undefined;
              return (
                <TitleCard
                  key={`${credit.type}-${credit.id}`}
                  title={credit}
                  badge={roleBadge}
                  backTo={`/person/${person.id}`}
                />
              );
            })}
          </div>
        ) : (
          <p className="rounded-xl border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
            {t("person_noCredits")}
          </p>
        )}
      </section>
    </div>
  );
}
