/**
 * Validates an internal `from` return path so the Back button on a title page
 * always points to the originating listing page (Search, Browse, Library, Home)
 * and can never open-redirect or loop back to the player (`/watch`).
 */
export interface BackTargetOptions {
  allowTitle?: boolean | undefined;
}

export function sanitizeBackTarget(
  raw: string | null | undefined,
  options?: BackTargetOptions,
): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 500) return undefined;
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\")) {
    return undefined;
  }
  if (
    trimmed.includes("\r") ||
    trimmed.includes("\n") ||
    trimmed.includes("\t") ||
    trimmed.includes("\0")
  ) {
    return undefined;
  }
  const pathOnly = (trimmed.split("?")[0] ?? "").split("#")[0] ?? "";
  if (
    pathOnly === "/watch" ||
    pathOnly.startsWith("/watch/") ||
    pathOnly === "/anime/watch" ||
    pathOnly.startsWith("/anime/watch/")
  ) {
    return undefined;
  }
  if (!options?.allowTitle && (pathOnly === "/title" || pathOnly.startsWith("/title/"))) {
    return undefined;
  }
  return trimmed;
}

export function getBackTargetFromLocation(
  location: {
    pathname: string;
    searchStr?: string | undefined;
  },
  options?: BackTargetOptions,
): string | undefined {
  const candidate = `${location.pathname}${location.searchStr ?? ""}`;
  return sanitizeBackTarget(candidate, options);
}
