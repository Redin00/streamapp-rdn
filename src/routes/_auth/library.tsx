import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { formatDistanceToNow } from "date-fns";
import { it as itLocale } from "date-fns/locale";
import {
  Bookmark,
  CalendarDays,
  CheckCircle2,
  ChevronDown,
  Clock,
  Film,
  FolderPlus,
  History,
  List,
  Loader2,
  Pencil,
  Play,
  Plus,
  Search,
  Trash2,
} from "lucide-react";
import { useMemo, useState } from "react";
import { z } from "zod";

import { TitleCard } from "@/components/TitleCard";
import { isAnimeSlug, parseAnimeId } from "@/lib/anime/types";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  customListsQuery,
  historyQuery,
  libraryQuery,
  profileStatsQuery,
  scopedCustomListsQuery,
  scopedHistoryQuery,
  scopedLibraryQuery,
  scopedProfileStatsQuery,
  upcomingQuery,
  watchedQuery,
} from "@/lib/auth/queries";
import type { CustomList, DataScope, WatchEntry } from "@/lib/auth/types";
import { useTranslation } from "@/lib/i18n-hook";
import { useSiteTheme } from "@/lib/theme-provider";
import {
  clearLocalWatchMarkers,
  clearMyCustomLists,
  clearMyHistory,
  clearMyLibrary,
  clearMyProgress,
  clearMyWatched,
  createCustomList,
  deleteCustomList,
  formatWatchPosition,
  removeFromCustomList,
  removeFromHistory,
  removeFromLibrary,
  updateCustomList,
} from "@/lib/library.functions";

const libraryTabSchema = z.enum(["list", "lists", "history", "upcoming"]);
type LibraryTab = z.infer<typeof libraryTabSchema>;

export const Route = createFileRoute("/_auth/library")({
  validateSearch: (search: Record<string, unknown>): { tab?: LibraryTab | undefined } => {
    const parsed = z.object({ tab: libraryTabSchema.optional() }).safeParse(search);
    if (!parsed.success || !parsed.data.tab) return {};
    return { tab: parsed.data.tab };
  },
  head: () => ({
    meta: [
      { title: "Library - StreamApp - Rdn" },
      {
        name: "description",
        content: "Titles you saved, custom lists, upcoming releases, stats, and watch history.",
      },
      { property: "og:title", content: "Library - StreamApp - Rdn" },
    ],
  }),
  loader: ({ context }) => {
    const scope: DataScope =
      (context as { initialTheme?: DataScope }).initialTheme === "anime" ? "anime" : "cinema";
    return Promise.all([
      context.queryClient.ensureQueryData(scopedHistoryQuery(scope)),
      context.queryClient.ensureQueryData(scopedLibraryQuery(scope)),
      context.queryClient.ensureQueryData(scopedCustomListsQuery(scope)),
      context.queryClient.ensureQueryData(scopedProfileStatsQuery(scope)),
    ]);
  },
  component: LibraryPage,
});

function episodeBadge(entry: WatchEntry) {
  if (isAnimeSlug(entry.slug)) {
    return entry.episode > 0 ? `EP ${entry.episode}` : undefined;
  }
  return entry.season > 0 ? `S${entry.season} - E${entry.episode}` : undefined;
}

function formatAirDate(raw: string, locale: "it" | "en"): string {
  const parsed = new Date(`${raw}T00:00:00`);
  if (Number.isNaN(parsed.getTime())) return raw;
  return new Intl.DateTimeFormat(locale === "it" ? "it-IT" : "en-US", {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(parsed);
}

type HistoryTypeFilter = "all" | "movie" | "tv";
type HistoryStatusFilter = "all" | "in_progress" | "completed";
type ClearTarget = "progress" | "history" | "watched" | "library" | "lists";

function LibraryPage() {
  const { tab: searchTab } = Route.useSearch();
  const { isAnimeTheme } = useSiteTheme();
  const scope: DataScope = isAnimeTheme ? "anime" : "cinema";
  const activeTab: LibraryTab =
    isAnimeTheme && searchTab === "upcoming" ? "list" : (searchTab ?? "list");
  const navigate = Route.useNavigate();
  const queryClient = useQueryClient();
  const { data: history } = useSuspenseQuery(scopedHistoryQuery(scope));
  const { data: library } = useSuspenseQuery(scopedLibraryQuery(scope));
  const { data: customLists } = useSuspenseQuery(scopedCustomListsQuery(scope));
  const { data: stats } = useSuspenseQuery(scopedProfileStatsQuery(scope));
  const { t, locale } = useTranslation();
  const upcomingState = useQuery({
    ...upcomingQuery(locale),
    enabled: !isAnimeTheme && activeTab === "upcoming",
  });

  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  // Custom list UI state
  const [selectedListId, setSelectedListId] = useState<number | null>(null);
  const [listDialogOpen, setListDialogOpen] = useState(false);
  const [editingList, setEditingList] = useState<CustomList | null>(null);
  const [listNameInput, setListNameInput] = useState("");
  const [listDescInput, setListDescInput] = useState("");
  const [listSubmitting, setListSubmitting] = useState(false);
  const [deletingList, setDeletingList] = useState<CustomList | null>(null);
  const [clearTarget, setClearTarget] = useState<ClearTarget | null>(null);
  const [clearing, setClearing] = useState(false);

  // History filter UI state
  const [historyQueryText, setHistoryQueryText] = useState("");
  const [historyType, setHistoryType] = useState<HistoryTypeFilter>("all");
  const [historyStatus, setHistoryStatus] = useState<HistoryStatusFilter>("all");

  const distanceOptions =
    locale === "it" ? { addSuffix: true, locale: itLocale } : { addSuffix: true };

  const activeCustomList = useMemo(() => {
    if (!customLists || customLists.length === 0) return null;
    if (selectedListId !== null) {
      const found = customLists.find((l) => l.id === selectedListId);
      if (found) return found;
    }
    return customLists[0] ?? null;
  }, [customLists, selectedListId]);

  const filteredHistory = useMemo(() => {
    const q = historyQueryText.trim().toLowerCase();
    return (history ?? []).filter((entry) => {
      if (historyType !== "all" && entry.title.type !== historyType) return false;
      if (historyStatus === "in_progress" && entry.marker <= 0) return false;
      if (historyStatus === "completed" && entry.marker > 0) return false;
      if (q) {
        const nameMatch = entry.title.name.toLowerCase().includes(q);
        const genreMatch = entry.title.genres.some((g) => g.toLowerCase().includes(q));
        if (!nameMatch && !genreMatch) return false;
      }
      return true;
    });
  }, [history, historyQueryText, historyType, historyStatus]);

  function switchTab(next: LibraryTab) {
    void navigate({ search: { tab: next }, replace: true });
  }

  async function remove(slug: string) {
    setBusy(slug);
    const result = await removeFromLibrary({ data: { slug } });
    setBusy(null);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    setError(null);
    void queryClient.invalidateQueries({ queryKey: libraryQuery.queryKey });
    void queryClient.invalidateQueries({ queryKey: profileStatsQuery.queryKey });
  }

  async function removeHistory(entry: WatchEntry) {
    setBusy(`${entry.slug}-${entry.season}-${entry.episode}`);
    const result = await removeFromHistory({
      data: { slug: entry.slug, season: entry.season, episode: entry.episode },
    });
    setBusy(null);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    setError(null);
    void queryClient.invalidateQueries({ queryKey: historyQuery.queryKey });
    void queryClient.invalidateQueries({ queryKey: profileStatsQuery.queryKey });
  }

  function openCreateListDialog() {
    setEditingList(null);
    setListNameInput("");
    setListDescInput("");
    setListDialogOpen(true);
  }

  function openEditListDialog(list: CustomList) {
    setEditingList(list);
    setListNameInput(list.name);
    setListDescInput(list.description);
    setListDialogOpen(true);
  }

  async function handleSaveList(ev: React.FormEvent) {
    ev.preventDefault();
    const name = listNameInput.trim();
    const description = listDescInput.trim();
    if (!name) return;
    setListSubmitting(true);
    setError(null);
    const res = editingList
      ? await updateCustomList({ data: { id: editingList.id, name, description } })
      : await createCustomList({ data: { name, description, scope } });
    setListSubmitting(false);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    setListDialogOpen(false);
    setSelectedListId(res.data.id);
    void queryClient.invalidateQueries({ queryKey: customListsQuery.queryKey });
    void queryClient.invalidateQueries({ queryKey: profileStatsQuery.queryKey });
  }

  async function handleDeleteList(list: CustomList) {
    setBusy(`delete-list-${list.id}`);
    const res = await deleteCustomList({ data: { id: list.id } });
    setBusy(null);
    setDeletingList(null);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    if (selectedListId === list.id) setSelectedListId(null);
    void queryClient.invalidateQueries({ queryKey: customListsQuery.queryKey });
    void queryClient.invalidateQueries({ queryKey: profileStatsQuery.queryKey });
  }

  async function handleRemoveListItem(listId: number, slug: string) {
    setBusy(`list-item-${listId}-${slug}`);
    const res = await removeFromCustomList({ data: { listId, slug } });
    setBusy(null);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    void queryClient.invalidateQueries({ queryKey: customListsQuery.queryKey });
    void queryClient.invalidateQueries({ queryKey: profileStatsQuery.queryKey });
  }

  async function handleConfirmClear(target: ClearTarget) {
    setClearing(true);
    setError(null);
    const res =
      target === "progress"
        ? await clearMyProgress({ data: { scope } })
        : target === "history"
          ? await clearMyHistory({ data: { scope } })
          : target === "watched"
            ? await clearMyWatched({ data: { scope } })
            : target === "library"
              ? await clearMyLibrary({ data: { scope } })
              : await clearMyCustomLists({ data: { scope } });
    setClearing(false);
    setClearTarget(null);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    if (target === "progress" || target === "history") {
      clearLocalWatchMarkers(scope);
      void queryClient.invalidateQueries({ queryKey: historyQuery.queryKey });
    }
    if (target === "watched") {
      void queryClient.invalidateQueries({ queryKey: watchedQuery.queryKey });
    }
    if (target === "library") {
      void queryClient.invalidateQueries({ queryKey: libraryQuery.queryKey });
    }
    if (target === "lists") {
      setSelectedListId(null);
      void queryClient.invalidateQueries({ queryKey: customListsQuery.queryKey });
    }
    void queryClient.invalidateQueries({ queryKey: profileStatsQuery.queryKey });
    void queryClient.invalidateQueries({ queryKey: upcomingQuery(locale).queryKey });
  }

  if (!history && !library) {
    return (
      <div className="space-y-4">
        <h1 className="font-display text-3xl font-semibold text-foreground">
          {t("library_title")}
        </h1>
        <p className="text-sm text-muted-foreground">{t("misc_error")}</p>
      </div>
    );
  }

  const maxGenreCount = stats?.topGenres[0]?.count ?? 1;
  const watchTimeLabel =
    stats && stats.totalWatchedSeconds > 0 && stats.totalWatchedSeconds < 3600
      ? `${Math.max(1, Math.round(stats.totalWatchedSeconds / 60))} min`
      : `${stats?.totalWatchedHours ?? 0} h`;

  const upcomingItems = upcomingState.data ?? [];
  const hasProgress = (stats?.inProgressCount ?? 0) > 0;
  const hasWatched = (stats?.moviesWatched ?? 0) + (stats?.episodesWatched ?? 0) > 0;
  const hasHistory = (history?.length ?? 0) > 0;
  const hasLibrary = (library?.length ?? 0) > 0;
  const hasLists = (customLists?.length ?? 0) > 0;

  const clearDialogCopy = clearTarget
    ? clearTarget === "progress"
      ? { title: t("clear_progressTitle"), desc: t("clear_progressDesc") }
      : clearTarget === "history"
        ? { title: t("clear_historyTitle"), desc: t("clear_historyDesc") }
        : clearTarget === "watched"
          ? { title: t("clear_watchedTitle"), desc: t("clear_watchedDesc") }
          : clearTarget === "library"
            ? { title: t("clear_libraryTitle"), desc: t("clear_libraryDesc") }
            : { title: t("clear_listsTitle"), desc: t("clear_listsDesc") }
    : null;

  return (
    <div className="min-w-0 space-y-8">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="font-display text-3xl font-semibold text-foreground">
              {t("library_title")}
            </h1>
            {isAnimeTheme ? (
              <span className="inline-flex items-center gap-1 rounded-full border border-primary/45 bg-primary/15 px-2.5 py-0.5 text-xs font-bold tracking-wider text-primary">
                アニメ · {t("nav_anime")}
              </span>
            ) : null}
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            {t("library_everythingSavedOrPlayed")}
          </p>
        </div>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="sm" className="gap-1.5" disabled={clearing}>
              <Trash2 className="size-3.5" />
              <span>{t("clear_manageData")}</span>
              <ChevronDown className="size-3 opacity-60" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-60">
            <DropdownMenuItem disabled={!hasProgress} onClick={() => setClearTarget("progress")}>
              {t("clear_progressLabel")}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={!hasHistory} onClick={() => setClearTarget("history")}>
              {t("clear_historyLabel")}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={!hasWatched} onClick={() => setClearTarget("watched")}>
              {t("clear_watchedLabel")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={!hasLibrary}
              onClick={() => setClearTarget("library")}
              className="text-destructive focus:text-destructive"
            >
              {t("clear_libraryLabel")}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={!hasLists}
              onClick={() => setClearTarget("lists")}
              className="text-destructive focus:text-destructive"
            >
              {t("clear_listsLabel")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {stats ? (
        <section className="space-y-4 rounded-2xl border border-border bg-card p-5">
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
            <div className="space-y-1">
              <p className="flex items-center gap-1.5 text-xs uppercase tracking-wider text-muted-foreground">
                <Clock className="size-3.5 text-primary" />
                {t("stats_watchTime")}
              </p>
              <p className="font-display text-2xl font-semibold text-card-foreground">
                {watchTimeLabel}
              </p>
            </div>
            <div className="space-y-1">
              <p className="flex items-center gap-1.5 text-xs uppercase tracking-wider text-muted-foreground">
                <CheckCircle2 className="size-3.5 text-emerald-400" />
                {t("stats_completed")}
              </p>
              <p className="font-display text-2xl font-semibold text-card-foreground">
                {stats.moviesWatched + stats.episodesWatched}
              </p>
              <p className="text-[11px] text-muted-foreground">
                {t("stats_completedBreakdown", {
                  movies: stats.moviesWatched,
                  episodes: stats.episodesWatched,
                })}
              </p>
            </div>
            <div className="space-y-1">
              <p className="flex items-center gap-1.5 text-xs uppercase tracking-wider text-muted-foreground">
                <Bookmark className="size-3.5 text-primary" />
                {t("stats_savedAndLists")}
              </p>
              <p className="font-display text-2xl font-semibold text-card-foreground">
                {stats.savedCount}
              </p>
              <p className="text-[11px] text-muted-foreground">
                {t("stats_listsCount", { count: stats.listsCount })}
              </p>
            </div>
            <div className="space-y-1">
              <p className="flex items-center gap-1.5 text-xs uppercase tracking-wider text-muted-foreground">
                <Film className="size-3.5 text-primary" />
                {t("stats_inProgress")}
              </p>
              <p className="font-display text-2xl font-semibold text-card-foreground">
                {stats.inProgressCount}
              </p>
            </div>
          </div>

          {stats.topGenres.length > 0 ? (
            <div className="space-y-2 border-t border-border pt-4">
              <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                {t("stats_topGenres")}
              </p>
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {stats.topGenres.map((g) => {
                  const pct = Math.max(8, Math.round((g.count / maxGenreCount) * 100));
                  return (
                    <div key={g.genre} className="space-y-1">
                      <div className="flex items-center justify-between text-xs">
                        <span className="truncate text-card-foreground">{g.genre}</span>
                        <span className="text-muted-foreground">{g.count}</span>
                      </div>
                      <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                        <div
                          className="h-full rounded-full bg-primary/80 transition-all"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}
        </section>
      ) : null}

      <div className="flex flex-wrap items-center gap-2 border-b border-border pb-3">
        {(
          [
            { id: "list", label: t("library_myList"), icon: Bookmark, count: library?.length ?? 0 },
            {
              id: "lists",
              label: t("library_customLists"),
              icon: List,
              count: customLists?.length ?? 0,
            },
            {
              id: "history",
              label: t("library_recentlyWatched"),
              icon: History,
              count: history?.length ?? 0,
            },
            ...(!isAnimeTheme
              ? [
                  {
                    id: "upcoming" as const,
                    label: t("library_upcoming"),
                    icon: CalendarDays,
                    count: upcomingState.data ? upcomingItems.length : undefined,
                  },
                ]
              : []),
          ] as const
        ).map(({ id, label, icon: Icon, count }) => (
          <button
            key={id}
            type="button"
            onClick={() => switchTab(id)}
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors sm:gap-2 sm:px-4 sm:text-sm ${
              activeTab === id
                ? "border-primary bg-primary text-primary-foreground"
                : "border-border bg-card text-muted-foreground hover:border-primary/50 hover:text-foreground"
            }`}
          >
            <Icon className="size-4" />
            <span>{label}</span>
            {count !== undefined ? (
              <span
                className={`rounded-full px-1.5 py-0.5 text-[11px] leading-none ${
                  activeTab === id ? "bg-primary-foreground/20" : "bg-muted text-muted-foreground"
                }`}
              >
                {count}
              </span>
            ) : null}
          </button>
        ))}
      </div>

      {error ? <p className="text-sm text-destructive">{error}</p> : null}

      {activeTab === "list" ? (
        <section className="space-y-4">
          {library && library.length > 0 ? (
            <>
              <div className="flex justify-end">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={clearing}
                  onClick={() => setClearTarget("library")}
                  className="gap-1.5 text-xs text-muted-foreground hover:border-destructive/60 hover:text-destructive"
                >
                  <Trash2 className="size-3.5" />
                  {t("clear_libraryLabel")}
                </Button>
              </div>
              <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">
                {library.map((item) => (
                  <div key={item.slug} className="min-w-0 space-y-1.5">
                    <TitleCard title={item.title} backTo="/library?tab=list" />
                    <div className="flex items-center justify-between gap-2 px-1">
                      <span className="truncate text-[11px] text-muted-foreground">
                        {t("library_addedAgo")} {formatDistanceToNow(item.addedAt, distanceOptions)}
                      </span>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy === item.slug}
                        onClick={() => void remove(item.slug)}
                        className="h-6 shrink-0 px-2 text-[11px] text-muted-foreground hover:text-destructive"
                      >
                        {t("library_remove")}
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            </>
          ) : (
            <p className="text-sm text-muted-foreground">{t("library_noWatchlistSub")}</p>
          )}
        </section>
      ) : null}

      {activeTab === "lists" ? (
        <section className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="font-display text-lg font-semibold text-foreground">
              {t("library_customLists")}
            </h2>
            <Button size="sm" onClick={openCreateListDialog} className="gap-1.5">
              <Plus className="size-4" />
              {t("lists_newList")}
            </Button>
          </div>

          {customLists && customLists.length > 0 ? (
            <>
              <div className="flex flex-wrap gap-2">
                {customLists.map((list) => (
                  <button
                    key={list.id}
                    type="button"
                    onClick={() => setSelectedListId(list.id)}
                    className={`inline-flex items-center gap-2 rounded-xl border px-3.5 py-2 text-left text-sm transition-colors ${
                      activeCustomList?.id === list.id
                        ? "border-primary bg-primary/10 text-foreground"
                        : "border-border bg-card text-muted-foreground hover:border-primary/40 hover:text-foreground"
                    }`}
                  >
                    <span className="font-medium">{list.name}</span>
                    <Badge variant="secondary" className="text-[11px]">
                      {list.items.length}
                    </Badge>
                  </button>
                ))}
              </div>

              {activeCustomList ? (
                <div className="space-y-4 rounded-2xl border border-border bg-card p-4 sm:p-5">
                  <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
                    <div className="min-w-0 flex-1 space-y-1">
                      <h3 className="break-words font-display text-xl font-semibold text-card-foreground">
                        {activeCustomList.name}
                      </h3>
                      {activeCustomList.description ? (
                        <p className="break-words text-sm text-muted-foreground">
                          {activeCustomList.description}
                        </p>
                      ) : null}
                      <p className="text-xs text-muted-foreground">
                        {t("lists_itemsCount", { count: activeCustomList.items.length })}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => openEditListDialog(activeCustomList)}
                        className="gap-1.5"
                      >
                        <Pencil className="size-3.5" />
                        {t("lists_rename")}
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setDeletingList(activeCustomList)}
                        className="gap-1.5 text-destructive hover:border-destructive/60 hover:bg-destructive/10 hover:text-destructive"
                      >
                        <Trash2 className="size-3.5" />
                        {t("lists_delete")}
                      </Button>
                    </div>
                  </div>

                  {activeCustomList.items.length > 0 ? (
                    <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">
                      {activeCustomList.items.map((item) => (
                        <div key={item.slug} className="min-w-0 space-y-1.5">
                          <TitleCard title={item.title} backTo="/library?tab=lists" />
                          <div className="flex items-center justify-between gap-2 px-1">
                            <span className="truncate text-[11px] text-muted-foreground">
                              {formatDistanceToNow(item.addedAt, distanceOptions)}
                            </span>
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={busy === `list-item-${activeCustomList.id}-${item.slug}`}
                              onClick={() =>
                                void handleRemoveListItem(activeCustomList.id, item.slug)
                              }
                              className="h-6 shrink-0 px-2 text-[11px] text-muted-foreground hover:text-destructive"
                            >
                              {t("library_remove")}
                            </Button>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="py-6 text-center text-sm text-muted-foreground">
                      {t("lists_emptyList")}
                    </p>
                  )}
                </div>
              ) : null}
            </>
          ) : (
            <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-border p-10 text-center">
              <FolderPlus className="size-8 text-muted-foreground" />
              <div className="space-y-1">
                <p className="font-medium text-foreground">{t("lists_emptyTitle")}</p>
                <p className="text-sm text-muted-foreground">{t("lists_emptySub")}</p>
              </div>
              <Button size="sm" onClick={openCreateListDialog} className="gap-1.5">
                <Plus className="size-4" />
                {t("lists_newList")}
              </Button>
            </div>
          )}
        </section>
      ) : null}

      {activeTab === "history" ? (
        <section className="space-y-4">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
            <div className="relative w-full max-w-sm flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={historyQueryText}
                onChange={(ev) => setHistoryQueryText(ev.target.value)}
                placeholder={t("history_searchPlaceholder")}
                className="pl-9"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {!isAnimeTheme ? (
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
                      onClick={() => setHistoryType(value)}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                        historyType === value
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
                    ["all", t("history_statusAll")],
                    ["in_progress", t("history_statusInProgress")],
                    ["completed", t("history_statusCompleted")],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => setHistoryStatus(value)}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                      historyStatus === value
                        ? "bg-primary text-primary-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {hasHistory ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={clearing}
                  onClick={() => setClearTarget("history")}
                  className="gap-1.5 text-xs text-muted-foreground hover:border-destructive/60 hover:text-destructive"
                >
                  <Trash2 className="size-3.5" />
                  {t("clear_historyLabel")}
                </Button>
              ) : null}
            </div>
          </div>

          {filteredHistory.length > 0 ? (
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">
              {filteredHistory.map((entry) => (
                <div
                  key={`${entry.slug}-${entry.season}-${entry.episode}`}
                  className="min-w-0 space-y-1.5"
                >
                  <TitleCard
                    title={entry.title}
                    badge={episodeBadge(entry)}
                    backTo="/library?tab=history"
                  />
                  <div className="space-y-1 px-1">
                    <div className="flex items-center justify-between gap-2">
                      <p className="truncate text-[11px] text-muted-foreground">
                        {formatDistanceToNow(entry.watchedAt, distanceOptions)}
                      </p>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy === `${entry.slug}-${entry.season}-${entry.episode}`}
                        onClick={() => void removeHistory(entry)}
                        className="h-6 shrink-0 px-2 text-[11px] text-muted-foreground hover:text-destructive"
                      >
                        {t("library_removeFromHistory")}
                      </Button>
                    </div>
                    {entry.marker > 0 ? (
                      <div className="flex items-center justify-between gap-2">
                        <p className="truncate text-[11px] text-muted-foreground">
                          {formatWatchPosition(entry.marker)}
                        </p>
                        {isAnimeSlug(entry.slug) ? (
                          <Link
                            to="/anime/watch/$id"
                            params={{
                              id: String(parseAnimeId(entry.slug) ?? entry.title.id),
                            }}
                            search={{
                              ep: Math.max(1, entry.episode || 1),
                              from: "/library?tab=history",
                            }}
                            className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-pink-400 hover:underline"
                          >
                            <Play className="size-3 fill-current" />
                            {t("watch_resume")}
                          </Link>
                        ) : (
                          <Link
                            to="/watch/$id"
                            params={{ id: entry.slug }}
                            search={{
                              ...(entry.season > 0 || entry.episode > 0
                                ? { s: entry.season, e: entry.episode }
                                : {}),
                              from: "/library?tab=history",
                            }}
                            className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-primary hover:underline"
                          >
                            <Play className="size-3 fill-current" />
                            {t("watch_resume")}
                          </Link>
                        )}
                      </div>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          ) : history && history.length > 0 ? (
            <p className="rounded-xl border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
              {t("history_noMatches")}
            </p>
          ) : (
            <p className="text-sm text-muted-foreground">{t("library_noHistorySub")}</p>
          )}
        </section>
      ) : null}

      {activeTab === "upcoming" ? (
        <section className="space-y-4">
          {upcomingState.isLoading ? (
            <div className="flex items-center justify-center gap-2 rounded-xl border border-border bg-card p-12 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              <span>{t("misc_loading")}</span>
            </div>
          ) : upcomingItems.length > 0 ? (
            <div className="grid gap-3 md:grid-cols-2">
              {upcomingItems.map((item) => {
                const countdownLabel =
                  item.daysUntil === 0
                    ? t("upcoming_today")
                    : item.daysUntil === 1
                      ? t("upcoming_tomorrow")
                      : t("upcoming_inDays", { days: item.daysUntil });
                const countdownClass =
                  item.daysUntil === 0
                    ? "bg-emerald-500/15 text-emerald-400 border-emerald-500/40"
                    : item.daysUntil <= 3
                      ? "bg-amber-500/15 text-amber-400 border-amber-500/40"
                      : "bg-primary/15 text-primary border-primary/40";
                return (
                  <Link
                    key={`${item.type}-${item.id}-${item.season}-${item.episode}`}
                    to="/title/$id"
                    params={{ id: item.slug }}
                    search={{ from: "/library?tab=upcoming" }}
                    className="group flex min-w-0 gap-3 overflow-hidden rounded-xl border border-border bg-card p-3 transition-colors hover:border-primary/60 sm:gap-4"
                  >
                    <img
                      src={item.posterUrl}
                      alt={item.name}
                      loading="lazy"
                      className="aspect-[2/3] w-16 shrink-0 rounded-lg object-cover"
                    />
                    <div className="flex min-w-0 flex-1 flex-col justify-between py-0.5">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <h3 className="truncate font-semibold text-card-foreground group-hover:text-primary">
                            {item.name}
                          </h3>
                          <span
                            className={`shrink-0 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${countdownClass}`}
                          >
                            {countdownLabel}
                          </span>
                        </div>
                        <p className="truncate text-xs text-muted-foreground">
                          {item.type === "tv" && item.season > 0
                            ? `S${item.season} E${item.episode}${item.episodeName ? ` · ${item.episodeName}` : ""}`
                            : t("titlecard_film")}
                        </p>
                      </div>
                      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                        <CalendarDays className="size-3.5 text-primary" />
                        <span>{formatAirDate(item.airDate, locale)}</span>
                      </div>
                    </div>
                  </Link>
                );
              })}
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-border p-10 text-center">
              <CalendarDays className="size-8 text-muted-foreground" />
              <p className="font-medium text-foreground">{t("upcoming_emptyTitle")}</p>
              <p className="max-w-md text-sm text-muted-foreground">{t("upcoming_emptySub")}</p>
            </div>
          )}
        </section>
      ) : null}

      <Dialog open={listDialogOpen} onOpenChange={setListDialogOpen}>
        <DialogContent className="max-w-md border-border bg-card">
          <DialogHeader>
            <DialogTitle>{editingList ? t("lists_rename") : t("lists_newList")}</DialogTitle>
          </DialogHeader>
          <form onSubmit={(ev) => void handleSaveList(ev)} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="custom-list-name">{t("lists_nameLabel")}</Label>
              <Input
                id="custom-list-name"
                value={listNameInput}
                onChange={(ev) => setListNameInput(ev.target.value)}
                placeholder={t("lists_newNamePlaceholder")}
                maxLength={80}
                required
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="custom-list-desc">{t("lists_descLabel")}</Label>
              <Input
                id="custom-list-desc"
                value={listDescInput}
                onChange={(ev) => setListDescInput(ev.target.value)}
                placeholder={t("lists_descPlaceholder")}
                maxLength={300}
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => setListDialogOpen(false)}>
                {t("misc_cancel")}
              </Button>
              <Button type="submit" disabled={listSubmitting || !listNameInput.trim()}>
                {listSubmitting ? t("misc_loading") : t("misc_save")}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={Boolean(deletingList)}
        onOpenChange={(open) => {
          if (!open) setDeletingList(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("lists_deleteTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("lists_deleteDesc", { name: deletingList?.name ?? "" })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("misc_cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (deletingList) void handleDeleteList(deletingList);
              }}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {t("lists_delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog
        open={Boolean(clearTarget)}
        onOpenChange={(open) => {
          if (!open) setClearTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{clearDialogCopy?.title ?? ""}</AlertDialogTitle>
            <AlertDialogDescription>{clearDialogCopy?.desc ?? ""}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("misc_cancel")}</AlertDialogCancel>
            <AlertDialogAction
              disabled={clearing}
              onClick={() => {
                if (clearTarget) void handleConfirmClear(clearTarget);
              }}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {clearing ? t("misc_loading") : t("clear_confirmAction")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
