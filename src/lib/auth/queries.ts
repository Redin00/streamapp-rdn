import { queryOptions } from "@tanstack/react-query";

import { getViewer } from "../auth.functions";
import {
  getCustomLists,
  getHistory,
  getLibrary,
  getProfileStats,
  getUpcoming,
  getWatchedEpisodes,
} from "../library.functions";
import type { DataScope } from "./types";

/**
 * `staleTime: Infinity` because the viewer only changes on sign-in and sign-out,
 * and both invalidate it explicitly. Without it every navigation would re-run
 * the route guard's round trip to the service.
 */
export const viewerQuery = queryOptions({
  queryKey: ["viewer"],
  queryFn: () => getViewer(),
  staleTime: Infinity,
});

export const libraryQuery = queryOptions({
  queryKey: ["library"],
  queryFn: () => getLibrary({}),
});

export const scopedLibraryQuery = (scope: DataScope) =>
  queryOptions({
    queryKey: ["library", scope],
    queryFn: () => getLibrary({ data: { scope } }),
  });

export const historyQuery = queryOptions({
  queryKey: ["history"],
  queryFn: () => getHistory({}),
});

export const scopedHistoryQuery = (scope: DataScope) =>
  queryOptions({
    queryKey: ["history", scope],
    queryFn: () => getHistory({ data: { scope } }),
  });

export const watchedQuery = queryOptions({
  queryKey: ["watched"],
  queryFn: () => getWatchedEpisodes({ data: {} }),
});

export const customListsQuery = queryOptions({
  queryKey: ["custom-lists"],
  queryFn: () => getCustomLists({}),
});

export const scopedCustomListsQuery = (scope: DataScope) =>
  queryOptions({
    queryKey: ["custom-lists", scope],
    queryFn: () => getCustomLists({ data: { scope } }),
  });

export const profileStatsQuery = queryOptions({
  queryKey: ["profile-stats"],
  queryFn: () => getProfileStats({}),
});

export const scopedProfileStatsQuery = (scope: DataScope) =>
  queryOptions({
    queryKey: ["profile-stats", scope],
    queryFn: () => getProfileStats({ data: { scope } }),
  });

export const upcomingQuery = (lang: "it" | "en") =>
  queryOptions({
    queryKey: ["upcoming", lang],
    queryFn: () => getUpcoming({ data: { lang } }),
    staleTime: 5 * 60_000,
  });
