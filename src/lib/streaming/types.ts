export type TitleType = "movie" | "tv";

export interface TitleSummary {
  id: number;
  slug: string;
  name: string;
  type: TitleType;
  year: number;
  score: number;
  posterUrl: string;
  backdropUrl: string;
  genres: string[];
  seasonsCount?: number | null | undefined;
  runtime?: number | null | undefined;
  plot?: string | undefined;
  itaAvailable?: boolean | undefined;
}

export interface Episode {
  id: number;
  number: number;
  name: string;
  plot: string;
  duration: number;
  stillUrl?: string | undefined;
  airDate?: string | null | undefined;
  score?: number | undefined;
}

export interface TitleTrailer {
  name: string;
  type: string;
  key: string;
  url: string;
}

export interface NextEpisodeInfo {
  season: number;
  episode: number;
  name: string;
  airDate: string;
  daysUntil: number;
}

export interface PersonSearchResult {
  id: number;
  name: string;
  department: string;
  profileUrl: string;
  knownFor: string[];
}

export interface Season {
  number: number;
  name: string;
  episodes: Episode[];
}

export interface TitleCollection {
  id: number;
  name: string;
  parts: TitleSummary[];
}

export interface PersonCredit {
  id: number;
  name: string;
  character?: string | undefined;
  job?: string | undefined;
  profileUrl: string;
}

export type PersonDepartment = "acting" | "directing" | "crew";

export interface PersonFilmographyItem extends TitleSummary {
  character?: string | undefined;
  job?: string | undefined;
  departments: PersonDepartment[];
  popularity: number;
}

export interface PersonDetail {
  id: number;
  name: string;
  biography: string;
  birthday: string | null;
  deathday: string | null;
  placeOfBirth: string | null;
  knownForDepartment: string;
  profileUrl: string;
  credits: PersonFilmographyItem[];
}

export interface UpcomingItem {
  id: number;
  slug: string;
  name: string;
  type: TitleType;
  posterUrl: string;
  backdropUrl: string;
  airDate: string;
  daysUntil: number;
  season: number;
  episode: number;
  episodeName: string;
  status: string;
}

export interface TitleDetail extends TitleSummary {
  originalTitle?: string | undefined;
  plot: string;
  tagline?: string | undefined;
  releaseDate?: string | null | undefined;
  certification?: string | null | undefined;
  originalLanguage?: string | undefined;
  originCountries?: string[] | undefined;
  studios?: string[] | undefined;
  budget?: number | undefined;
  revenue?: number | undefined;
  episodesCount?: number | null | undefined;
  nextEpisodeToAir?: NextEpisodeInfo | null | undefined;
  tvStatus?: string | undefined;
  quality: string;
  runtime: number;
  status: string;
  cast: string[];
  castPeople?: PersonCredit[] | undefined;
  directors?: PersonCredit[] | undefined;
  trailerUrl?: string | undefined;
  trailers?: TitleTrailer[] | undefined;
  tmdbId?: number | null | undefined;
  imdbId?: string | null | undefined;
  seasons: Season[];
  collection?: TitleCollection | null | undefined;
  recommendations?: TitleSummary[] | undefined;
}

export type PlayerProviderId = "vixsrc" | "bingeapi";

export interface PlayerProviderConfig {
  id: PlayerProviderId;
  label: string;
  domain: string;
  enabled: boolean;
}

/** Response of GET /player — the embed hosts used to build playback URLs. */
export interface PlayerConfig {
  provider: string;
  domain: string;
  enabled: boolean;
  providers?: PlayerProviderConfig[] | undefined;
}

/**
 * Response of GET /stream — an HLS master playlist playable without the embed
 * iframe, so the host's page (and its ad tag) never loads.
 */
export interface StreamSource {
  provider: string;
  playlistUrl: string;
  /** Playlist token expiry, as a unix timestamp in seconds. */
  expiresAt: number;
  fhd: boolean;
}

export interface LibraryStats {
  totalTitles: number;
  movies: number;
  series: number;
  averageScore: number;
  genreBreakdown: { genre: string; count: number }[];
  weeklyViews: { day: string; views: number }[];
}

export type CatalogueType = "all" | "movie" | "tv";
export type CatalogueSort = "popularity" | "rating" | "newest";
export type CatalogueDecade = "all" | "2020s" | "2010s" | "2000s" | "1990s" | "classic";

export interface CataloguePage {
  items: TitleSummary[];
  page: number;
  totalPages: number;
  totalResults: number;
  genres: string[];
}
